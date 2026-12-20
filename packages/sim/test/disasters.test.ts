import { describe, expect, it } from "vitest";
import { DisasterPhase } from "../src/disasters.ts";
import { dumpState, hashDump } from "../src/dump.ts";
import { EntityType } from "../src/entities.ts";
import { Sim, type SimEvent } from "../src/sim.ts";
import { deserializeSimState, serializeSimState } from "../src/state-snapshot.ts";

type DisasterEvent = Extract<SimEvent, { type: "disaster" }>;

function collectDisasters(sim: Sim, ticks: number): DisasterEvent[] {
  const out: DisasterEvent[] = [];
  for (let i = 0; i < ticks; i++) {
    sim.step();
    for (const ev of sim.events) {
      if (ev.type === "disaster") out.push(ev);
    }
  }
  return out;
}

function captureHubSafeCells(sim: Sim, radiusCells: number): { cell: number; h: number; t: number }[] {
  const e = sim.world.entities;
  const w = sim.world.width;
  const h = sim.world.height;
  const r2 = radiusCells * radiusCells;
  const seen = new Set<number>();
  const out: { cell: number; h: number; t: number }[] = [];
  for (let id = 0; id < e.highWater; id++) {
    if (!e.alive[id] || e.type[id] !== EntityType.Hub) continue;
    const hx = e.posX[id] >> 17;
    const hy = e.posY[id] >> 17;
    for (let y = Math.max(0, hy - radiusCells); y <= Math.min(h - 1, hy + radiusCells); y++) {
      for (let x = Math.max(0, hx - radiusCells); x <= Math.min(w - 1, hx + radiusCells); x++) {
        const dx = x - hx;
        const dy = y - hy;
        if (dx * dx + dy * dy > r2) continue;
        const cell = y * w + x;
        if (seen.has(cell)) continue;
        seen.add(cell);
        out.push({ cell, h: sim.world.heights[cell], t: sim.world.terrain[cell] });
      }
    }
  }
  return out;
}

describe("dynamic disasters", () => {
  it('disasters: "off" never emits disaster events and leaves sim.rngs.disasters untouched', () => {
    const sim = new Sim({ seed: 11, players: 2, disasters: "off" });
    const initialRng = sim.rngs.disasters.getState();
    expect(sim.disasters.nextTick).toBe(-1);

    const events = collectDisasters(sim, 4500);
    expect(events).toEqual([]);
    expect(sim.rngs.disasters.getState()).toEqual(initialRng);
    expect(sim.disasters.phase).toBe(DisasterPhase.Idle);
  });

  it.each(["light", "chaos"] as const)(
    'disasters: "%s" is deterministic over 4,500 ticks and hashDump matches stateHash in idle, warning, and active phases',
    (mode) => {
      const a = new Sim({ seed: 42, players: 2, disasters: mode, biome: "canyon" });
      const b = new Sim({ seed: 42, players: 2, disasters: mode, biome: "canyon" });
      const eventsA: DisasterEvent[] = [];
      const eventsB: DisasterEvent[] = [];
      let checkedIdle = false;
      let checkedWarning = false;
      let checkedActive = false;

      for (let t = 0; t < 4500; t++) {
        if (!checkedIdle && a.disasters.phase === DisasterPhase.Idle) {
          expect(hashDump(dumpState(a))).toBe(a.stateHash());
          checkedIdle = true;
        }
        if (!checkedWarning && a.disasters.phase === DisasterPhase.Warning) {
          expect(hashDump(dumpState(a))).toBe(a.stateHash());
          checkedWarning = true;
        }
        if (!checkedActive && a.disasters.phase === DisasterPhase.Active) {
          expect(hashDump(dumpState(a))).toBe(a.stateHash());
          checkedActive = true;
        }

        a.step();
        b.step();

        for (const ev of a.events) if (ev.type === "disaster") eventsA.push(ev);
        for (const ev of b.events) if (ev.type === "disaster") eventsB.push(ev);

        if (a.tick % 500 === 0) {
          expect(a.stateHash()).toBe(b.stateHash());
        }
      }

      expect(a.stateHash()).toBe(b.stateHash());
      expect(eventsA).toEqual(eventsB);
      expect(eventsA.some((e) => e.phase === "warning")).toBe(true);
      expect(eventsA.some((e) => e.phase === "active")).toBe(true);
      expect(checkedIdle).toBe(true);
      expect(checkedWarning).toBe(true);
      expect(checkedActive).toBe(true);
    },
  );

  it("never terraforms cells within hubSafeRadiusM of any alive hub", () => {
    const biomes = ["canyon", "marsh", "city", "volcanic"] as const;
    let totalActive = 0;

    for (const biome of biomes) {
      for (const seed of [7, 23]) {
        const sim = new Sim({ seed, players: 2, disasters: "chaos", biome });
        const maxSafeCells = Math.max(...sim.content.disasters.map((d) => d.hubSafeRadiusCells));
        const protectedCells = captureHubSafeCells(sim, maxSafeCells);
        expect(protectedCells.length).toBeGreaterThan(0);

        const events = collectDisasters(sim, 3600);
        totalActive += events.filter((e) => e.phase === "active").length;

        for (const c of protectedCells) {
          expect(sim.world.heights[c.cell], `height modified near hub (biome=${biome}, seed=${seed})`).toBe(c.h);
          expect(sim.world.terrain[c.cell], `terrain modified near hub (biome=${biome}, seed=${seed})`).toBe(c.t);
        }
      }
    }
    expect(totalActive).toBeGreaterThan(0);
  });

  it("snapshot round-trip during warning and active phases preserves exact subsequent transitions and hashes", () => {
    const sim = new Sim({ seed: 19, players: 2, disasters: "chaos", biome: "marsh" });
    let restoredFromWarning: Sim | null = null;
    let restoredFromActive: Sim | null = null;

    const origEventsAfterWarning: DisasterEvent[] = [];
    const warnEvents: DisasterEvent[] = [];
    const origEventsAfterActive: DisasterEvent[] = [];
    const activeEvents: DisasterEvent[] = [];

    for (let t = 0; t < 4500; t++) {
      sim.step();

      if (!restoredFromWarning && sim.disasters.phase === DisasterPhase.Warning) {
        const snap = serializeSimState(sim);
        restoredFromWarning = deserializeSimState(snap);
        expect(restoredFromWarning.stateHash()).toBe(sim.stateHash());
        expect(restoredFromWarning.disasters.phase).toBe(DisasterPhase.Warning);
        continue;
      }

      if (!restoredFromActive && sim.disasters.phase === DisasterPhase.Active) {
        const snap = serializeSimState(sim);
        restoredFromActive = deserializeSimState(snap);
        expect(restoredFromActive.stateHash()).toBe(sim.stateHash());
        expect(restoredFromActive.disasters.phase).toBe(DisasterPhase.Active);
        if (restoredFromWarning) {
          restoredFromWarning.step();
          for (const ev of sim.events) if (ev.type === "disaster") origEventsAfterWarning.push(ev);
          for (const ev of restoredFromWarning.events) if (ev.type === "disaster") warnEvents.push(ev);
          expect(restoredFromWarning.stateHash()).toBe(sim.stateHash());
        }
        continue;
      }

      if (restoredFromWarning) {
        restoredFromWarning.step();
        for (const ev of sim.events) if (ev.type === "disaster") origEventsAfterWarning.push(ev);
        for (const ev of restoredFromWarning.events) if (ev.type === "disaster") warnEvents.push(ev);
        if (sim.tick % 250 === 0) expect(restoredFromWarning.stateHash()).toBe(sim.stateHash());
      }

      if (restoredFromActive) {
        restoredFromActive.step();
        for (const ev of sim.events) if (ev.type === "disaster") origEventsAfterActive.push(ev);
        for (const ev of restoredFromActive.events) if (ev.type === "disaster") activeEvents.push(ev);
        if (sim.tick % 250 === 0) expect(restoredFromActive.stateHash()).toBe(sim.stateHash());
      }
    }

    expect(restoredFromWarning).not.toBeNull();
    expect(restoredFromActive).not.toBeNull();
    expect(restoredFromWarning?.stateHash()).toBe(sim.stateHash());
    expect(restoredFromActive?.stateHash()).toBe(sim.stateHash());
    expect(warnEvents).toEqual(origEventsAfterWarning);
    expect(activeEvents).toEqual(origEventsAfterActive);
    expect(origEventsAfterWarning.some((e) => e.phase === "active")).toBe(true);
    expect(origEventsAfterWarning.some((e) => e.phase === "ended")).toBe(true);
    expect(origEventsAfterActive.some((e) => e.phase === "ended")).toBe(true);
  });

  it("earthquake and flash_flood modify heights or terrain cleanly", () => {
    let sawEarthquakeHeightChange = false;
    for (let seed = 1; seed <= 12 && !sawEarthquakeHeightChange; seed++) {
      const sim = new Sim({ seed, players: 2, disasters: "chaos", biome: "city" });
      let beforeHeights: Uint8Array | null = null;
      for (let t = 0; t < 2600; t++) {
        const prePhase = sim.disasters.phase;
        if (prePhase === DisasterPhase.Warning && sim.tick + 1 === sim.disasters.phaseUntil) {
          beforeHeights = sim.world.heights.slice();
        }
        sim.step();
        const activeEv = sim.events.find((e): e is DisasterEvent => e.type === "disaster" && e.phase === "active");
        if (activeEv?.disasterId === "earthquake") {
          // Run one tick so pending delayTicks=0 terraform executes.
          const snapBefore = beforeHeights ?? sim.world.heights.slice();
          sim.step();
          for (let i = 0; i < sim.world.heights.length; i++) {
            if (sim.world.heights[i] !== snapBefore[i]) {
              sawEarthquakeHeightChange = true;
              break;
            }
          }
          break;
        }
      }
    }

    let sawFloodTerrainChange = false;
    for (let seed = 1; seed <= 12 && !sawFloodTerrainChange; seed++) {
      const sim = new Sim({ seed, players: 2, disasters: "chaos", biome: "marsh" });
      let beforeTerrain: Uint8Array | null = null;
      for (let t = 0; t < 3200; t++) {
        if (sim.disasters.phase === DisasterPhase.Warning && sim.tick + 1 === sim.disasters.phaseUntil) {
          beforeTerrain = sim.world.terrain.slice();
        }
        sim.step();
        const activeEv = sim.events.find((e): e is DisasterEvent => e.type === "disaster" && e.phase === "active");
        if (activeEv?.disasterId === "flash_flood") {
          const snapBefore = beforeTerrain ?? sim.world.terrain.slice();
          sim.step();
          for (let i = 0; i < sim.world.terrain.length; i++) {
            if (sim.world.terrain[i] !== snapBefore[i]) {
              sawFloodTerrainChange = true;
              break;
            }
          }
          break;
        }
      }
    }

    expect(sawEarthquakeHeightChange || sawFloodTerrainChange).toBe(true);
  });
});
