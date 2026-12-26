/**
 * ADR-0041, Verification. The truth and fairness tests run the real sim through the worker host: the marking comes
 * from the posted match state and snapshot, and is compared with what the strike really did.
 */
import { readFileSync } from "node:fs";
import { BIOME_IDS, BIOMES, ciede2000, type Hex, hexToLab, VFX } from "@faultline/art-tokens";
import { DISASTERS, type DisasterDef } from "@faultline/content";
import {
  CHUNK,
  CHUNK_CELLS,
  type MatchStatePayload,
  type Sim,
  type SimConfig,
  STATUS_SLOTS,
  StatusSlot,
  shapeCells,
  TerrainType,
  TICK_MS,
  UnitFlag,
} from "@faultline/sim";
import { type HostEnv, SimHost } from "@faultline/sim/worker";
import type { FromWorker, ToWorker } from "@faultline/sim/worker-protocol";
import { describe, expect, it } from "vitest";
import { decodeClientMap, STARTER_MAP_IDS } from "../src/map-loader.ts";
import {
  type DisasterGrid,
  type DisasterScene,
  DisasterTracker,
  disasterTiming,
  disasterZone,
  hubCells,
} from "../src/render/disaster-zone.ts";
import { FOG_SHADE, FogView } from "../src/render/fog-view.ts";
import { matchConfig, proposeDescriptor } from "../src/sim-config.ts";
import { disasterMarkerRect, MARKER_MIN_PX } from "../src/ui/minimap.ts";

/** A worker host on a manual clock, with the page's copy of the terrain and the newest posted state. */
class Host implements HostEnv {
  readonly host: SimHost;
  private t = 0;
  private timers: { at: number; fn: () => void }[] = [];
  private release: ArrayBuffer[] = [];
  state!: MatchStatePayload;
  snapshot = new Int32Array(0);
  fog = new FogView();
  grid!: DisasterGrid;
  /** Chunks that arrived since the test last looked. */
  chunks: number[] = [];

  constructor(msg: Omit<Extract<ToWorker, { type: "init" }>, "type" | "localPlayer" | "inputDelayTicks">) {
    this.host = new SimHost(this);
    this.host.handle({ type: "init", localPlayer: 0, inputDelayTicks: 3, ...msg });
  }

  get sim(): Sim {
    return this.host.sim as Sim;
  }

  now(): number {
    return this.t;
  }
  wake(fn: () => void, ms: number): unknown {
    const timer = { at: this.t + ms, fn };
    this.timers.push(timer);
    return timer;
  }
  cancel(handle: unknown): void {
    this.timers = this.timers.filter((t) => t !== handle);
  }
  post(msg: FromWorker): void {
    if (msg.type === "matchState") this.state = msg;
    else if (msg.type === "snapshot" && msg.buffer) {
      const view = new Int32Array(msg.buffer);
      this.snapshot = view.slice();
      this.release.push(msg.buffer);
    } else if (msg.type === "fog") {
      this.fog.apply(msg);
    } else if (msg.type === "ready") {
      this.fog.resize(msg.width, msg.height);
      const { width, height, heights, terrain, flags } = msg;
      this.grid = { width, height, heights, terrain, flags };
    } else if (msg.type === "terrain") {
      const { width, heights, terrain, flags } = this.grid;
      const across = width / CHUNK;
      msg.chunks.forEach((chunk, i) => {
        this.chunks.push(chunk);
        for (let y = 0; y < CHUNK; y++) {
          const to = (Math.floor(chunk / across) * CHUNK + y) * width + (chunk % across) * CHUNK;
          const from = i * CHUNK_CELLS + y * CHUNK;
          heights.set(msg.heights.subarray(from, from + CHUNK), to);
          terrain.set(msg.terrain.subarray(from, from + CHUNK), to);
          flags.set(msg.flags.subarray(from, from + CHUNK), to);
        }
      });
    }
  }

  /** Runs the worker's clock until the sim has reached `tick`. */
  to(tick: number): void {
    for (let guard = 0; this.sim.tick < tick && guard < 100_000; guard++) {
      this.t += TICK_MS;
      for (const timer of this.timers.splice(0)) {
        if (timer.at <= this.t) timer.fn();
        else this.timers.push(timer);
      }
      for (const buffer of this.release.splice(0)) this.host.handle({ type: "release", buffer });
    }
  }

  step(ticks = 1): void {
    this.to(this.sim.tick + ticks);
  }

  /** Brings on the next disaster now, and returns once the posted state has it. */
  disaster(): void {
    this.sim.disasters.nextTick = this.sim.tick + 1;
    for (let i = 0; i < 12 && !this.state.activeDisaster; i++) this.step();
    expect(this.state.activeDisaster?.phase).toBe("warning");
  }
}

const maps = STARTER_MAP_IDS.map((id) =>
  decodeClientMap(new Uint8Array(readFileSync(new URL(`../../../maps/${id}.fmap`, import.meta.url)))),
);

function mapConfig(map: (typeof maps)[number], seed: number, disasters: "light" | "chaos", fog = false): SimConfig {
  const descriptor = proposeDescriptor({
    matchId: "truth",
    seed,
    map: { id: map.id, hash: map.hash },
    slots: [
      { leader: "terra", team: 0 },
      { leader: "sylva", team: 1 },
    ],
    disasters,
    fog,
  });
  return matchConfig(descriptor, map);
}

interface Watched {
  id: number;
  unit: boolean;
  flying: boolean;
}

/**
 * Puts units, fliers and turrets of one team around the zone, plays the strike and compares. Returns what happened,
 * so that the caller can tell that the runs covered what they should.
 */
function strike(run: Host, spareHub: boolean, label: string) {
  const sim = run.sim;
  const { content } = sim;
  const e = sim.world.entities;
  const { width, height } = sim.world;
  // Every entity on one team, so that nothing fires. The players keep theirs, or the match would be over.
  for (let id = 0; id < e.highWater; id++) if (e.alive[id]) e.team[id] = 0;

  const posted = run.state.activeDisaster;
  if (!posted) throw new Error("no disaster");
  const def = DISASTERS.find((d) => d.id === posted.disasterId) as DisasterDef;
  const tracker = new DisasterTracker(run.grid);
  const scene = () => tracker.update(run.state, run.state.tick, run.snapshot, 0, false) as DisasterScene;
  const first = scene().zone;
  const bounds = first.bounds ?? { x0: 0, y0: 0, x1: width - 1, y1: height - 1 };

  if (spareHub && first.hit.length > 0) {
    const c = first.hit[first.hit.length >> 1] as number;
    sim.spawnStructure(content.hubDef, 0, ((c % width) * 2 + 1) * 65536, (Math.floor(c / width) * 2 + 1) * 65536, 0);
  }

  const ground = content.units.findIndex((u) => u.id === "vg_rifle_squad");
  const flyer = content.units.findIndex((_, i) => ((content.uFlags[i] as number) & UnitFlag.Flying) !== 0);
  const turret = content.source.buildings.findIndex((b) => b.id === "turret_ground");
  const watched: Watched[] = [];
  const stride = first.global ? 8 : 3;
  let n = 0;
  for (let y = Math.max(0, bounds.y0 - 3); y <= Math.min(height - 1, bounds.y1 + 3); y += stride) {
    for (let x = Math.max(0, bounds.x0 - 3); x <= Math.min(width - 1, bounds.x1 + 3); x += stride) {
      const px = (x * 2 + 1) * 65536;
      const py = (y * 2 + 1) * 65536;
      const kind = n++ % 3;
      const id =
        kind === 2 ? sim.spawnStructure(turret, 0, px, py, 0) : sim.spawnUnit(kind === 1 ? flyer : ground, 0, px, py);
      watched.push({ id, unit: kind !== 2, flying: kind === 1 });
    }
  }

  // The rest of the warning is skipped; the strike itself is the sim's.
  sim.disasters.phaseUntil = sim.tick + 8;
  run.to(sim.disasters.phaseUntil);
  expect(run.state.activeDisaster?.phase, label).toBe("warning");
  const zone = scene().zone;

  const terrain = sim.world.terrain.slice();
  const before = watched.map(({ id }) => ({
    hp: e.hp[id] as number,
    type: e.type[id],
    cell: (e.posY[id] >> 17) * width + (e.posX[id] >> 17),
    status: e.statusUntil.slice(id * STATUS_SLOTS, (id + 1) * STATUS_SLOTS),
  }));
  run.step();
  expect(sim.disasters.phase, label).not.toBe(1);

  const inHit = new Set(zone.hit);
  const applies = (w: Watched) =>
    def.effects.some(
      (ef) =>
        (ef.kind === "damage" && (ef.target === "all" || (ef.target === "units") === w.unit)) ||
        (ef.kind === "status" && w.unit && (ef.status !== "aircraftSlow" || w.flying) && ef.status !== "blind"),
    );
  // The volcano's later crystal patch is marked, but nothing is damaged there.
  const oneWay = def.id === "volcano";
  const wrong: string[] = [];
  let struck = 0;
  let spared = 0;
  watched.forEach((w, i) => {
    const was = before[i] as (typeof before)[number];
    const slot = w.id * STATUS_SLOTS + StatusSlot.Slow;
    const slowed = (e.statusUntil[slot] as number) > (was.status[StatusSlot.Slow] as number);
    const affected = !e.alive[w.id] || e.type[w.id] !== was.type || (e.hp[w.id] as number) < was.hp || slowed;
    const expected = applies(w) && (zone.global || inHit.has(was.cell));
    if (affected) struck++;
    else if (applies(w)) spared++;
    if (affected !== expected && !(oneWay && expected)) {
      wrong.push(`${w.unit ? "unit" : "turret"} at cell ${was.cell}: hit ${affected}, marked ${expected}`);
    }
  });
  expect(wrong.slice(0, 5), `${label} ${def.id}`).toEqual([]);

  const flooded: number[] = [];
  for (let c = 0; c < terrain.length; c++) {
    if (terrain[c] !== TerrainType.Water && sim.world.terrain[c] === TerrainType.Water) flooded.push(c);
  }
  expect([...zone.low], `${label} ${def.id} flooded cells`).toEqual(flooded);

  return { def, posted, zone, struck, spared, flooded: flooded.length };
}

describe("truth: the marking against the strike (ADR-0041)", () => {
  it("marks exactly what each starter map's disasters hit and flood, in Light and Chaos", () => {
    const seen = new Map<string, number>();
    let diagonal = 0;
    let clamped = 0;
    let dry = 0;
    let flooded = 0;
    for (const map of maps) {
      for (const mode of ["light", "chaos"] as const) {
        for (let seed = 1; seed <= 20; seed++) {
          const run = new Host({ config: mapConfig(map, seed, mode), mode: "local" });
          run.disaster();
          const result = strike(run, seed % 2 === 0, `${map.id} ${mode} seed ${seed}`);
          const { def, posted, zone } = result;
          seen.set(def.id, (seen.get(def.id) ?? 0) + result.struck);
          if (def.id === "earthquake") {
            if (posted.cx !== posted.cx2 && posted.cy !== posted.cy2) diagonal++;
            const edge = [1, map.map.width - 2];
            if ([posted.cx, posted.cy, posted.cx2, posted.cy2].some((v) => edge.includes(v))) clamped++;
          }
          if (def.id === "flash_flood") {
            if (result.flooded > 0) flooded++;
            else dry++;
          }
          // The marker stays big enough to see on the biggest map.
          if (zone.bounds) {
            const rect = disasterMarkerRect(zone.bounds, map.map.width, map.map.height, 188);
            expect(Math.min(rect.w, rect.h)).toBeGreaterThanOrEqual(MARKER_MIN_PX);
          }
        }
      }
    }
    // The four disasters that occur, each of which really hit something, and the awkward shapes.
    expect([...seen.keys()].sort()).toEqual(["earthquake", "flash_flood", "meteor_shower", "sandstorm"]);
    for (const [id, struck] of seen) expect(struck, id).toBeGreaterThan(0);
    expect(diagonal, "diagonal lines").toBeGreaterThan(0);
    expect(clamped, "clamped lines").toBeGreaterThan(0);
    expect(flooded, "floods with water").toBeGreaterThan(0);
    expect(dry, "floods that found no low ground").toBeGreaterThan(0);
  }, 60_000);

  it("keeps the volcano's damage inside the marking, on the procedural map", () => {
    let volcanoes = 0;
    for (let seed = 1; volcanoes < 4 && seed < 60; seed++) {
      const run = new Host({ config: { seed, disasters: "chaos" }, mode: "local" });
      run.disaster();
      if (run.state.activeDisaster?.disasterId !== "volcano") continue;
      volcanoes++;
      expect(strike(run, volcanoes % 2 === 0, `volcano seed ${seed}`).struck).toBeGreaterThan(0);
    }
    expect(volcanoes).toBe(4);
  }, 30_000);

  it("posts both ends of a line, and one point twice for any other shape", () => {
    let lines = 0;
    let points = 0;
    for (let seed = 1; (lines < 1 || points < 1) && seed < 40; seed++) {
      const run = new Host({ config: { seed, disasters: "chaos" }, mode: "local" });
      run.disaster();
      const d = run.state.activeDisaster as NonNullable<MatchStatePayload["activeDisaster"]>;
      expect([d.cx2, d.cy2]).toEqual([run.sim.disasters.cx2, run.sim.disasters.cy2]);
      if (d.cx === d.cx2 && d.cy === d.cy2) points++;
      else lines++;
    }
    expect(lines * points).toBeGreaterThan(0);
  });
});

describe("fairness: hidden hubs do not show (ADR-0041 §6)", () => {
  it("leaves a hole only around a hub the team can see", () => {
    const run = new Host({ config: { seed: 5, disasters: "chaos", fog: true }, mode: "local" });
    run.disaster();
    const sim = run.sim;
    const ds = sim.disasters;
    const e = sim.world.entities;
    const { width } = sim.world;
    // A flood in the middle of the map, which player 0 has not seen.
    ds.activeIndex = sim.content.disasters.findIndex((d) => d.def.id === "flash_flood");
    ds.cx = ds.cx2 = width >> 1;
    ds.cy = ds.cy2 = width >> 1;
    ds.phaseUntil = sim.tick + 2000;
    const at = (x: number, y: number): [number, number] => [(x * 2 + 1) * 65536, (y * 2 + 1) * 65536];
    const hub = sim.spawnStructure(sim.content.hubDef, 1, ...at(ds.cx - 6, ds.cy), 0);
    const tracker = new DisasterTracker(run.grid);
    const shown = new Int32Array(run.snapshot.length);
    const look = () => {
      run.step(12);
      const filtered = run.fog.filter(run.snapshot, shown);
      const scene = tracker.update(run.state, run.state.tick, filtered, 0, false) as DisasterScene;
      return { hit: [...scene.zone.hit], bounds: scene.zone.bounds, hubs: hubCells(filtered, width) };
    };

    const hidden = look();
    expect(run.fog.active).toBe(true);
    expect(run.fog.seesPoint((ds.cx - 6) * 2 + 1, ds.cy * 2 + 1)).toBe(false);
    // The unfiltered snapshot would give the hub away: the filtering is what hides it.
    expect(hubCells(run.snapshot, width).length).toBeGreaterThan(hidden.hubs.length);
    [e.posX[hub], e.posY[hub]] = at(ds.cx + 6, ds.cy + 4);
    const moved = look();
    expect(moved.hit).toEqual(hidden.hit);
    expect(moved.bounds).toEqual(hidden.bounds);

    // A unit beside the hub brings it into sight.
    const unit = sim.content.units.findIndex((u) => u.id === "vg_rifle_squad");
    sim.spawnUnit(unit, 0, ...at(ds.cx + 8, ds.cy + 4));
    const seen = look();
    expect(seen.hubs.length).toBeGreaterThan(moved.hubs.length);
    expect(seen.hit.length).toBeLessThan(hidden.hit.length);
    expect(seen.hit).not.toContain((ds.cy + 4) * width + ds.cx + 6);
    expect(hidden.hit).toContain((ds.cy + 4) * width + ds.cx + 6);
    expect(seen.bounds).toEqual(hidden.bounds);
  });
});

/** What of a scene ends up on screen. */
const picture = (s: DisasterScene | null) =>
  s && {
    stage: s.stage,
    key: s.key,
    seconds: s.seconds,
    progress: s.progressPct,
    alpha: Math.round(s.zoneAlpha * 100),
    hit: s.zoneAlpha > 0 ? [...s.zone.hit] : [],
    low: s.zoneAlpha > 0 ? [...s.zone.low] : [],
    water: s.zone.water,
    marker: s.marker,
    banner: s.banner,
  };

describe("phases (ADR-0041 §2)", () => {
  const def = (id: string) => DISASTERS.find((d) => d.id === id) as DisasterDef;
  const posted = (id: string, phase: "warning" | "active", remainingTicks: number) => ({
    disasterId: id,
    name: def(id).name,
    phase,
    cx: 40,
    cy: 40,
    cx2: 40,
    cy2: 40,
    x: 81,
    y: 81,
    radiusM: 40,
    remainingTicks,
    totalTicks: phase === "warning" ? def(id).warningTicks : def(id).durationTicks,
  });

  it("follows the table for every disaster", () => {
    const stages = (id: string, elapsed: number) =>
      disasterTiming(posted(id, "active", def(id).durationTicks - elapsed), def(id), 1000 + elapsed, 1000 + elapsed)
        .stage;
    for (const id of ["flash_flood", "earthquake", "volcano", "sandstorm"]) {
      expect([stages(id, 0), stages(id, 19), stages(id, 20), stages(id, def(id).durationTicks - 1)]).toEqual([
        "struck",
        "struck",
        "lasting",
        "lasting",
      ]);
    }
    for (const id of ["meteor_shower"]) {
      expect([stages(id, 0), stages(id, 19), stages(id, 20), stages(id, 59)]).toEqual([
        "struck",
        "struck",
        "over",
        "over",
      ]);
    }
  });

  it("counts a warning that has run out as struck while the active state is 3 ticks late, under one key", () => {
    const d = def("earthquake");
    // Warning posted at tick 996 with 4 ticks left: the strike is at 1000.
    const late = posted("earthquake", "warning", 4);
    expect(disasterTiming(late, d, 996, 999.5).stage).toBe("warning");
    for (const drawn of [1000, 1001, 1002, 1003]) expect(disasterTiming(late, d, 996, drawn).stage).toBe("struck");
    const active = posted("earthquake", "active", d.durationTicks - 4);
    expect(disasterTiming(active, d, 1004, 1003).key).toBe(disasterTiming(late, d, 996, 990).key);
  });

  it("draws nothing once the match has an outcome", () => {
    const grid = flatGrid(128);
    const tracker = new DisasterTracker(grid);
    const state = { tick: 0, outcome: null, activeDisaster: posted("earthquake", "warning", 100) };
    const empty = new Int32Array(8);
    expect(tracker.update(state as unknown as MatchStatePayload, 0, empty, 0, false)).not.toBeNull();
    const over = { ...state, outcome: { winnerTeam: 0, reason: "hubs", tick: 0 } };
    expect(tracker.update(over as unknown as MatchStatePayload, 0, empty, 0, false)).toBeNull();
  });

  it("pulses once a second of real time, stops while paused and stays still with reduced motion", () => {
    const tracker = new DisasterTracker(flatGrid(128));
    const state = {
      tick: 0,
      outcome: null,
      activeDisaster: posted("flash_flood", "warning", 400),
    } as unknown as MatchStatePayload;
    const empty = new Int32Array(8);
    const at = (tick: number, ms: number, reduced = false) =>
      tracker.update(state, tick, empty, ms, reduced) as DisasterScene;
    at(0, 0);
    // 4x speed: 4 ticks a frame at 20 frames a second, and still one pulse a second.
    let ms = 0;
    let tick = 0;
    const pulses: number[] = [];
    const next = (ticks: number, wait: number, reduced = false) => {
      tick += ticks;
      ms += wait;
      return at(tick, ms, reduced);
    };
    for (let i = 0; i < 20; i++) pulses.push(next(4, 50).pulse);
    expect(pulses[9]).toBeCloseTo(1, 5);
    expect(pulses[19]).toBeCloseTo(0, 5);
    const running = next(4, 250);
    const paused = next(0, 300);
    expect(paused.moving).toBe(false);
    expect(paused.pulse).toBe(running.pulse);
    expect(next(0, 5000).seconds).toBe(running.seconds);
    expect(next(1, 50, true).pulse).toBe(0);
  });

  it("shows the same picture after joining late, after seeking and at 4x as after playing", () => {
    const config = mapConfig(maps.find((m) => m.id === "crystal-marsh") as (typeof maps)[number], 3, "chaos");
    const live = new Host({ config, mode: "local" });
    live.disaster();
    live.sim.disasters.activeIndex = live.sim.content.disasters.findIndex((d) => d.def.id === "flash_flood");
    live.sim.disasters.phaseUntil = live.sim.tick + 60;
    live.step(4);
    const strikeTick = live.sim.disasters.phaseUntil;

    const played = new DisasterTracker(live.grid);
    const frames = new Map<number, ReturnType<typeof picture>>();
    const record: { state: MatchStatePayload; snapshot: Int32Array; tick: number; terrain: Uint8Array }[] = [];
    live.chunks = [];
    for (let tick = live.sim.tick; tick <= strikeTick + 100; tick++) {
      live.to(tick);
      played.terrainChanged(live.chunks.splice(0));
      frames.set(tick, picture(played.update(live.state, tick, live.snapshot, 0, false)));
      record.push({ state: live.state, snapshot: live.snapshot, tick, terrain: live.grid.terrain.slice() });
    }
    expect(frames.get(strikeTick - 1)?.stage).toBe("warning");
    expect(frames.get(strikeTick - 1)?.low.length).toBeGreaterThan(0);
    expect(frames.get(strikeTick + 30)).toMatchObject({ stage: "lasting", water: true, low: [], hit: [] });

    const same = (tracker: DisasterTracker, grid: DisasterGrid, i: number) => {
      const r = record[i] as (typeof record)[number];
      grid.terrain.set(r.terrain);
      tracker.terrainChanged([...Array((grid.width / CHUNK) * (grid.height / CHUNK)).keys()]);
      expect(picture(tracker.update(r.state, r.tick, r.snapshot, 0, false)), `tick ${r.tick}`).toEqual(
        frames.get(r.tick),
      );
    };
    const copy = () => ({ ...live.grid, terrain: live.grid.terrain.slice() });
    // Joined late: a new page at any tick.
    for (let i = 0; i < record.length; i += 7) {
      const grid = copy();
      same(new DisasterTracker(grid), grid, i);
    }
    // Seeking: one tracker jumping back and forth, and then 4x, every fourth tick.
    const grid = copy();
    const seeker = new DisasterTracker(grid);
    for (const i of [record.length - 1, 0, record.length >> 1, 2, record.length - 5, 1]) same(seeker, grid, i);
    seeker.reset();
    for (let i = 0; i < record.length; i += 4) same(seeker, grid, i);
  });

  it("works out the zone again when its ground changes, and not otherwise", () => {
    const grid = flatGrid(128);
    const tracker = new DisasterTracker(grid);
    const state = {
      tick: 0,
      outcome: null,
      activeDisaster: posted("flash_flood", "warning", 400),
    } as unknown as MatchStatePayload;
    const zone = () => (tracker.update(state, 0, new Int32Array(8), 0, false) as DisasterScene).zone;
    const first = zone();
    expect(first.low.length).toBe(first.hit.length);
    tracker.terrainChanged([0]);
    expect(zone()).toBe(first);
    grid.heights.fill(5);
    tracker.terrainChanged([2 * 8 + 2]);
    expect(zone().low.length).toBe(0);
  });
});

function flatGrid(size: number): DisasterGrid {
  return {
    width: size,
    height: size,
    heights: new Uint8Array(size * size).fill(1),
    terrain: new Uint8Array(size * size),
    flags: new Uint8Array(size * size),
  };
}

describe("the zone's shape", () => {
  it("bounds the whole shape, hubs or not, so that the marker says nothing about them", () => {
    const def = DISASTERS.find((d) => d.id === "meteor_shower") as DisasterDef;
    const place = { cx: 40, cy: 40, cx2: 40, cy2: 40 };
    const grid = flatGrid(128);
    const open = disasterZone(def, place, grid, []);
    const covered = disasterZone(def, place, grid, [40 * 128 + 40]);
    expect(covered.hit.length).toBe(0);
    expect(covered.bounds).toEqual(open.bounds);
    const dims = { ...grid, chunksX: 8, chunksY: 8 };
    expect([...open.hit]).toEqual(
      [...shapeCells(dims, { kind: "circle", radiusM: 8 }, 40, 40, 40, 40)].sort((a, b) => a - b),
    );
    // A meteor's zone is a few pixels on a 256-cell map; its marker is not.
    const bounds = open.bounds as NonNullable<typeof open.bounds>;
    const rect = disasterMarkerRect(bounds, 256, 256, 188);
    expect([rect.w, rect.h]).toEqual([MARKER_MIN_PX, MARKER_MIN_PX]);
  });
});

describe("contrast of bone and ink (ADR-0041 §4)", () => {
  const scaled = (hex: Hex, factor: number): Hex =>
    `#${[1, 3, 5]
      .map((i) =>
        Math.round(Number.parseInt(hex.slice(i, i + 2), 16) * factor)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")}`;

  it("keeps one of the two at least 30 ΔE from every ground colour, seen, explored and unexplored", () => {
    const marks = [VFX.hazard.light, VFX.hazard.dark].map((c) => hexToLab(c));
    for (const id of BIOME_IDS) {
      const biome = BIOMES[id];
      const ground = [...Object.values(biome.terrain), ...biome.strata, biome.dugEarth];
      for (const [name, shade] of Object.entries(FOG_SHADE)) {
        for (const colour of ground) {
          const lab = hexToLab(scaled(colour, shade / 255));
          const best = Math.max(...marks.map((m) => ciede2000(m, lab)));
          expect(best, `${id} ${colour} ${name}`).toBeGreaterThanOrEqual(30);
        }
      }
    }
  });
});

describe("truth: the ground the earthquake changes (ADR-0041)", () => {
  it("changes ground only inside the marking, and keeps changing it until the banner stops saying so", () => {
    let quakes = 0;
    for (const map of maps) {
      for (let seed = 1; seed <= 4; seed++) {
        const run = new Host({ config: mapConfig(map, seed, "chaos"), mode: "local" });
        run.disaster();
        const sim = run.sim;
        sim.disasters.activeIndex = sim.content.disasters.findIndex((d) => d.def.id === "earthquake");
        sim.disasters.cx = sim.disasters.cx2 = sim.world.width >> 1;
        sim.disasters.cy = (sim.world.height >> 1) - 30;
        sim.disasters.cy2 = (sim.world.height >> 1) + 30;
        sim.disasters.phaseUntil = sim.tick + 8;
        run.step(4);
        const tracker = new DisasterTracker(run.grid);
        const look = () => tracker.update(run.state, sim.tick, run.snapshot, 0, false) as DisasterScene;
        const inHit = new Set(look().zone.hit);
        const before = sim.world.heights.slice();
        run.to(sim.disasters.phaseUntil + 40);
        const half = [...sim.world.heights].filter((h, c) => h !== before[c]).length;
        expect(look().stage).toBe("lasting");
        expect(look().zoneAlpha).toBe(1);
        run.step(48);
        const changed: number[] = [];
        for (let c = 0; c < before.length; c++) if (sim.world.heights[c] !== before[c]) changed.push(c);
        expect(changed.filter((c) => !inHit.has(c))).toEqual([]);
        expect(changed.length).toBeGreaterThan(half);
        quakes++;
      }
    }
    expect(quakes).toBe(16);
  }, 30_000);
});
