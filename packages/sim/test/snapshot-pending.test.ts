/**
 * A snapshot must continue bit-identically even when pathing has not yet caught up with the terrain:
 * edits waiting for the next `Pathing.update`, a portal graph newer than that update, and route
 * distances older than the terrain they were computed from (ADR-0014 §2).
 */
import { type Command, CommandKind, NO_UNIT } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { NEUTRAL_PLAYER, STATUS_SLOTS } from "../src/constants.ts";
import { EntityType, Order, StatusSlot } from "../src/entities.ts";
import { cellsInSquare, chunkOfCell } from "../src/heightfield.ts";
import type { PathingSnapshotData } from "../src/pathing/pathing.ts";
import type { PortalGraph } from "../src/pathing/portal-graph.ts";
import { Sim, type SimConfig } from "../src/sim.ts";
import { deserializeSimState, serializeSimState } from "../src/state-snapshot.ts";
import { powersSystem } from "../src/systems.ts";
import { applyTerraform } from "../src/terraform.ts";
import { TerrainType } from "../src/terrain.ts";

const CONTINUE_TICKS = 300;
/** A chunk corner on open ground, clear of both bases and the bedrock lanes. */
const CX = 64;
const CY = 32;

interface Internals {
  readonly pathKey: Uint16Array;
  keyOf(cell: number): number;
  readonly dDist: (Uint32Array | null)[];
}

const internals = (sim: Sim) => sim.pathing as unknown as Internals;

/** Chunks holding a terrain edit that pathing has not consumed yet. */
function pendingChunks(sim: Sim): number[] {
  const p = internals(sim);
  const out = new Set<number>();
  for (let c = 0; c < sim.world.cellCount; c++) {
    if (p.keyOf(c) !== p.pathKey[c]) out.add(chunkOfCell(sim.world, c));
  }
  return [...out];
}

function idsOf(sim: Sim, player: number, types: number[]): number[] {
  const e = sim.world.entities;
  const out: number[] = [];
  for (let id = 0; id < e.highWater; id++) {
    if (e.alive[id] && e.owner[id] === player && types.includes(e.type[id])) out.push(id);
  }
  return out;
}

function march(sim: Sim): Command[] {
  return [0, 1].map((player) => ({
    kind: CommandKind.Move,
    player,
    flags: 0,
    units: idsOf(sim, player, [EntityType.Unit]),
    x: (player === 0 ? CX + 30 : CX - 30) * 131072,
    y: CY * 131072,
  }));
}

/** Both sides marching across the map: the graph, routes and fields all exist. */
function marching(config: Partial<SimConfig> = {}): Sim {
  const sim = new Sim({ seed: 7, players: 2, chargeTerraform: false, ...config });
  sim.step(march(sim));
  sim.run(60);
  return sim;
}

function expectSameDerived(a: Sim, b: Sim): void {
  expect(internals(b).pathKey).toEqual(internals(a).pathKey);
  a.pathing.graphs.forEach((g, k) => {
    const h = b.pathing.graphs[k];
    expect(h === null).toBe(g === null);
    if (!g || !h) return;
    const view = (x: PortalGraph) => [x.nodeCell, x.mask, x.cc, x.chunkNodes, x.intra];
    expect(view(h)).toEqual(view(g));
  });
  for (let d = 0; d < a.pathing.dGoal.length; d++) {
    if (a.pathing.dGoal[d] < 0 || !a.pathing.routeCurrent(d)) continue;
    const g = a.pathing.graphs[a.pathing.dClass[d]] as PortalGraph;
    g.ensureDense();
    expect(internals(b).dDist[d]?.subarray(0, g.denseCount), `route ${d}`).toEqual(
      internals(a).dDist[d]?.subarray(0, g.denseCount),
    );
  }
}

/** Restores `sim` (and a restore of that restore) and requires all three to stay identical. */
function expectContinues(sim: Sim): void {
  const bytes = serializeSimState(sim);
  const first = deserializeSimState(bytes, sim.content.source);
  expect(serializeSimState(first)).toEqual(bytes);
  expectSameDerived(sim, first);
  const second = deserializeSimState(serializeSimState(first), sim.content.source);
  for (let t = 0; t < CONTINUE_TICKS; t++) {
    // March back half way through, so later edits are routed over.
    const cmds = t === CONTINUE_TICKS / 2 ? march(sim) : [];
    sim.step(cmds);
    first.step(cmds);
    second.step(cmds);
    expect([first.stateHash(), second.stateHash()], `tick ${sim.tick}`).toEqual([sim.stateHash(), sim.stateHash()]);
  }
  const end = serializeSimState(sim);
  expect(serializeSimState(first)).toEqual(end);
  expect(serializeSimState(second)).toEqual(end);
}

/** Runs the first content effect matching `id` and `kind` now, outside `step`, so it stays unconsumed. */
function fire(sim: Sim, id: string, kind: "terraform" | "setTerrain", cx: number, cy: number, player = 0): void {
  const c = sim.content;
  const power = c.powers.findIndex((p) => p.def.id === id);
  const disaster = c.disasters.findIndex((d) => d.def.id === id);
  const source = power >= 0 ? c.powers[power] : c.disasters[disaster];
  const effect = source.effects.findIndex((e) => e.kind === kind);
  expect(effect).toBeGreaterThanOrEqual(0);
  const i = sim.peCount++;
  sim.peTick[i] = sim.tick;
  sim.pePlayer[i] = power >= 0 ? player : NEUTRAL_PLAYER;
  sim.pePower[i] = power >= 0 ? power : -1 - disaster;
  sim.peEffect[i] = effect;
  sim.peCoords.set([cx, cy, cx + 6, cy], i * 4);
  powersSystem(sim);
}

const command = (sim: Sim, cmd: Command) => (sim as unknown as { applyCommand(c: Command): void }).applyCommand(cmd);

describe("snapshot with pathing behind the terrain", () => {
  it("continues after a Dozer finishes its edit on the snapshot tick", () => {
    const sim = marching();
    const [dozer] = idsOf(sim, 0, [EntityType.Dozer]);
    const cx = (sim.world.entities.posX[dozer] >> 17) + 3;
    const cy = (sim.world.entities.posY[dozer] >> 17) - 8;
    sim.step([{ kind: CommandKind.Terraform, player: 0, unit: dozer, cx, cy, radius: 2, delta: 2 }]);
    for (let t = 0; t < 600 && pendingChunks(sim).length === 0; t++) sim.step();
    expect(pendingChunks(sim).length).toBeGreaterThan(0);
    expectContinues(sim);
  });

  const cases: [string, (sim: Sim) => void, number][] = [
    [
      "an instant terraform command on a chunk corner",
      (sim) =>
        command(sim, {
          kind: CommandKind.Terraform,
          player: 0,
          unit: NO_UNIT,
          cx: CX,
          cy: CY,
          radius: 3,
          delta: 2,
        }),
      4,
    ],
    ["an over-time terraform power", (sim) => fire(sim, "terra_raise_ridge", "terraform", CX - 3, CY), 2],
    ["a large over-time terraform power", (sim) => fire(sim, "terra_tectonic_shift", "terraform", CX, CY), 2],
    ["a terraform disaster", (sim) => fire(sim, "earthquake", "terraform", CX - 8, CY), 1],
    ["a setTerrain disaster", (sim) => fire(sim, "flash_flood", "setTerrain", CX - 3, CY), 1],
    ["a map-wide setTerrain power", (sim) => fire(sim, "mara_deluge", "setTerrain", CX, CY), 4],
    [
      "a combat crater on a chunk border",
      (sim) => {
        applyTerraform(sim.world, [CY * sim.world.width + CX - 1], -2, { player: NEUTRAL_PLAYER });
      },
      1,
    ],
    [
      "a ramp",
      (sim) => {
        applyTerraform(sim.world, cellsInSquare(sim.world, CX, CY, 2), 0, { player: NEUTRAL_PLAYER });
      },
      2,
    ],
  ];

  for (const [name, edit, chunks] of cases) {
    it(`continues with a pending edit from ${name}`, () => {
      const sim = marching();
      edit(sim);
      expect(pendingChunks(sim).length).toBeGreaterThanOrEqual(chunks);
      expectContinues(sim);
    });
  }

  it("continues with a pending terrain revert", () => {
    const sim = marching();
    fire(sim, "flash_flood", "setTerrain", CX - 3, CY);
    expect(sim.reverts.length).toBeGreaterThan(0);
    sim.run(2);
    expect(pendingChunks(sim)).toEqual([]);
    sim.reverts[0].tick = sim.tick;
    powersSystem(sim);
    expect(pendingChunks(sim).length).toBeGreaterThan(0);
    expectContinues(sim);
  });

  it("continues when a route is older than the terrain around its goal", () => {
    const sim = new Sim({ seed: 7, players: 2, chargeTerraform: false });
    sim.world.heights.fill(3);
    sim.world.terrain.fill(TerrainType.Grass);
    sim.world.flags.fill(0);
    sim.world.regions.rebuildAll();
    for (let c = 0; c < sim.world.chunkCount; c++) sim.world.markChunkDirty(c);
    // Goal near a chunk corner, off every straight line between that chunk's portals.
    const goal = 66;
    const units = idsOf(sim, 0, [EntityType.Unit]);
    sim.step([{ kind: CommandKind.Move, player: 0, flags: 0, units, x: goal * 131072, y: goal * 131072 }]);
    sim.run(20);
    const graph = sim.pathing.graph(0);
    const epoch = graph.epoch;
    const ring = cellsInSquare(sim.world, goal, goal, 1).filter((c) => c !== goal * sim.world.width + goal);
    for (const c of ring) sim.world.terrain[c] = TerrainType.Water;
    sim.world.markChunkDirty(chunkOfCell(sim.world, goal * sim.world.width + goal));
    sim.step();
    expect(pendingChunks(sim)).toEqual([]);
    // The portal graph did not change, so the route is still "current" with its old distances.
    expect(graph.epoch).toBe(epoch);
    expectContinues(sim);
  });

  for (const undone of [false, true]) {
    it(`continues when the graph was first built after ${undone ? "an edit that is then undone" : "an edit"}`, () => {
      const sim = new Sim({ seed: 7, players: 2, chargeTerraform: false });
      const cell = CY * sim.world.width + CX - 1;
      const edit = (delta: number) => applyTerraform(sim.world, [cell], delta, { player: NEUTRAL_PLAYER });
      const before = sim.world.heights[cell];
      edit(before > 1 ? -2 : 2);
      expect(sim.pathing.graphs.every((g) => g === null)).toBe(true);
      sim.pathing.graph(0);
      expect(pendingChunks(sim).length).toBeGreaterThan(0);
      if (undone) {
        edit(before - sim.world.heights[cell]);
        expect(pendingChunks(sim)).toEqual([]);
      }
      expectContinues(sim);
    });
  }
});

describe("snapshot decoding of the pathing differences", () => {
  /** A state with a pending edit, a graph built after it and a route older than its goal chunk. */
  function captured(): { sim: Sim; data: PathingSnapshotData } {
    const sim = marching();
    applyTerraform(sim.world, cellsInSquare(sim.world, CX, CY, 2), 2, { player: NEUTRAL_PLAYER });
    const data = sim.pathing.captureSnapshotData(sim.world.entities.highWater);
    return { sim, data };
  }

  const restore = (sim: Sim, data: PathingSnapshotData) => sim.pathing.restoreSnapshotData(data, sim.tick);
  const keys = (cells: number[], values: number[]) => ({
    cells: Int32Array.from(cells),
    keys: Uint16Array.from(values),
  });

  it("stores only what differs from the current terrain", () => {
    const sim = marching();
    const clean = serializeSimState(sim);
    const data = sim.pathing.captureSnapshotData(sim.world.entities.highWater);
    expect(data.pendingKeys.cells.length).toBe(0);
    expect(data.graphKeys.every((d) => d.cells.length === 0)).toBe(true);
    applyTerraform(sim.world, [CY * sim.world.width + CX], 2, { player: NEUTRAL_PLAYER });
    // One cell index and key.
    expect(serializeSimState(sim).length - clean.length).toBe(6);
  });

  it("rejects malformed cell lists, keys and route seeds", () => {
    const { sim, data } = captured();
    expect(data.pendingKeys.cells.length).toBeGreaterThan(1);
    expect(() => restore(sim, data)).not.toThrow();
    const bad = [
      keys([-1], [0]),
      keys([sim.world.cellCount], [0]),
      keys([5, 5], [0, 0]),
      keys([6, 5], [0, 0]),
      keys([5], []),
      keys([5], [15]),
      keys([5], [0xffff]),
    ];
    for (const pendingKeys of bad) expect(() => restore(sim, { ...data, pendingKeys })).toThrow(/state snapshot/);
    for (const diff of bad) {
      expect(() => restore(sim, { ...data, graphKeys: [diff, data.graphKeys[1]] })).toThrow(/state snapshot/);
    }
    const route = sim.pathing.dGoal.findIndex((goal, d) => goal >= 0 && sim.pathing.routeCurrent(d));
    expect(route).toBeGreaterThanOrEqual(0);
    for (const dest of [route, 255, 9999]) {
      const routeSeeds = [{ dest, seeds: new Uint32Array(65) }];
      expect(() => restore(sim, { ...data, routeSeeds })).toThrow(/state snapshot route/);
    }
  });

  it("rejects the previous format version", () => {
    const bytes = serializeSimState(marching());
    bytes[4] = 2;
    expect(() => deserializeSimState(bytes)).toThrow(/formatVersion 2/);
  });
});

it("a held unit in a crowd keeps the goal distance of its last step", () => {
  const sim = marching();
  const e = sim.world.entities;
  const [mover, settled] = idsOf(sim, 0, [EntityType.Unit]);
  expect(e.moving[mover]).toBe(1);
  expect(sim.sepGrid.tickDist[mover]).toBeGreaterThan(0);
  // An ally that has arrived, touching the mover on the side of its goal; the mover is then stunned.
  e.posX[settled] = e.posX[mover] + Math.sign(e.targetX[mover] - e.posX[mover]) * 65536;
  e.posY[settled] = e.posY[mover];
  e.moving[settled] = 0;
  e.order[settled] = Order.Idle;
  e.stuck[mover] = 8;
  e.statusUntil[mover * STATUS_SLOTS + StatusSlot.Stun] = sim.tick + 20;
  // Far enough back that the unit counts as progressing, as a restored 0 would not.
  sim.sepGrid.tickDist[mover] += e.speed[mover];
  const restored = deserializeSimState(serializeSimState(sim), sim.content.source);
  sim.step([]);
  expect(e.stuck[mover], "progress was judged against the old distance").toBe(7);
  restored.step([]);
  expect(restored.stateHash()).toBe(sim.stateHash());
});
