import { FACTIONS, LEADERS, VFX } from "@faultline/art-tokens";
import { BUILDINGS, UNITS } from "@faultline/content";
import {
  EntityType,
  type FogPayload,
  NO_ENTITY,
  SNAPSHOT_HEADER,
  SNAPSHOT_INTS,
  SNAPSHOT_STRIDE,
  SnapEntityFlag,
  SnapField,
} from "@faultline/sim";
import { type InstancedMesh, PerspectiveCamera, Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";
import { CombatFx } from "../src/render/combat-fx.ts";
import {
  blastSize,
  type Death,
  DeathWatcher,
  DUST_SPACING_M,
  DustTrails,
  damageTypeOf,
  MAX_GAP_TICKS,
} from "../src/render/combat-fx-events.ts";
import {
  BLAST_COLORS,
  BlastSize,
  CombatFxSim,
  FlashGate,
  FX_CAPACITY,
  HIT_COLORS,
  MAX_FLASHES_PER_SECOND,
  MAX_GLINTS_PER_SECOND,
  MAX_LIVE_PARTICLES,
  ParticlePool,
} from "../src/render/combat-fx-sim.ts";
import { CombatVfx, MAX_TRACERS } from "../src/render/combat-vfx.ts";
import { FogView } from "../src/render/fog-view.ts";
import { EntityInterpolator } from "../src/render/interpolation.ts";
import type { ShotEvent } from "../src/render/shot-feed.ts";

interface Entity {
  id: number;
  type?: number;
  def?: number;
  owner?: number;
  x?: number;
  z?: number;
  targetId?: number;
}

function snapshot(tick: number, entities: Entity[]): Int32Array {
  const s = new Int32Array(SNAPSHOT_INTS);
  s[0] = tick;
  s[1] = entities.length;
  entities.forEach((e, i) => {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    s[o + SnapField.Id] = e.id;
    s[o + SnapField.Type] = e.type ?? EntityType.Unit;
    s[o + SnapField.Def] = e.def ?? 0;
    s[o + SnapField.Owner] = e.owner ?? 0;
    s[o + SnapField.X] = Math.round((e.x ?? 10) * 65536);
    s[o + SnapField.Y] = Math.round((e.z ?? 10) * 65536);
    s[o + SnapField.Hp] = 100;
    s[o + SnapField.MaxHp] = 100;
    s[o + SnapField.Flags] = e.targetId === undefined ? 0 : SnapEntityFlag.Engaged;
    s[o + SnapField.TargetId] = e.targetId ?? NO_ENTITY;
  });
  return s;
}

const unit = (id: string) => UNITS.findIndex((u) => u.id === id);
const building = (id: string) => BUILDINGS.findIndex((b) => b.id === id);

/** A repeatable stand-in for `Math.random`. */
function seeded(seed = 1): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function deaths(watcher: DeathWatcher, snap: Int32Array, sees: (owner: number) => boolean = () => true): Death[] {
  const out: Death[] = [];
  watcher.observe(snap, sees, (d) => out.push({ ...d }));
  return out;
}

/** A 64×64 cell fog view where player 0 is the local team and nothing else is visible. */
function darkFog(): FogView {
  const fog = new FogView();
  fog.resize(64, 64);
  fog.apply({ visible: new Uint32Array(128), explored: new Uint32Array(128), allies: 1 } as unknown as FogPayload);
  return fog;
}

describe("real deaths", () => {
  it("reports an entity that left the snapshot, with its last place and kind", () => {
    const watcher = new DeathWatcher();
    const tank = unit("vg_dozer");
    expect(deaths(watcher, snapshot(1, [{ id: 3, def: tank, x: 20, z: 30 }, { id: 4 }]))).toEqual([]);
    const gone = deaths(watcher, snapshot(2, [{ id: 4 }]));
    expect(gone).toEqual([{ id: 3, x: 20, z: 30, type: EntityType.Unit, def: tank, owner: 0, expired: false }]);
    expect(deaths(watcher, snapshot(3, [{ id: 4 }]))).toEqual([]);
  });

  it("does not report a unit that fog merely hides, since it stays in the unfiltered snapshot", () => {
    const fx = new CombatFx(new Scene(), { factionOf: () => 0, onWater: () => false, rand: seeded() });
    const all = snapshot(1, [{ id: 7, owner: 1, x: 10, z: 10 }]);
    const fog = darkFog();
    const frame = (s: Int32Array, shown: Int32Array, fog: FogView) => {
      const interp = new EntityInterpolator();
      interp.update(shown, shown, 1);
      const camera = new PerspectiveCamera();
      fx.update({ dt: 0.016, all: s, shown, interp, ground: () => 0, fog, camera, reducedMotion: false });
    };
    const clear = new FogView();
    const visible = clear.filter(all, new Int32Array(SNAPSHOT_INTS));
    frame(all, visible, clear);
    // The next tick it walks into fog: gone from what is shown, still in the sim.
    const moved = snapshot(2, [{ id: 7, owner: 1, x: 10, z: 10 }]);
    const hidden = fog.filter(moved, new Int32Array(SNAPSHOT_INTS));
    expect(hidden[1]).toBe(0);
    frame(moved, hidden, fog);
    expect(fx.sim.liveCount).toBe(0);
  });

  it("stays quiet about an enemy that dies unwatched, and reports a watched one and every ally", () => {
    const watcher = new DeathWatcher();
    const fog = darkFog();
    const sees = (owner: number) => fog.isAlly(owner);
    deaths(
      watcher,
      snapshot(1, [
        { id: 1, owner: 1 },
        { id: 2, owner: 0 },
      ]),
      sees,
    );
    expect(deaths(watcher, snapshot(2, []), sees).map((d) => d.owner)).toEqual([0]);
    deaths(watcher, snapshot(3, [{ id: 5, owner: 1 }]), () => true);
    expect(deaths(watcher, snapshot(4, []), () => true)).toHaveLength(1);
  });

  it("treats an id reused between two snapshots as a death of its old holder", () => {
    const watcher = new DeathWatcher();
    deaths(watcher, snapshot(1, [{ id: 1, owner: 0, x: 5 }]));
    const gone = deaths(watcher, snapshot(2, [{ id: 1, owner: 1, x: 50 }]));
    expect(gone.map((d) => [d.owner, d.x])).toEqual([[0, 5]]);
  });

  it("says nothing after a long gap, a rewind or a reset, so a catch-up does not set everything off", () => {
    const watcher = new DeathWatcher();
    const army = Array.from({ length: 50 }, (_, i) => ({ id: i }));
    deaths(watcher, snapshot(100, army));
    expect(deaths(watcher, snapshot(101 + MAX_GAP_TICKS, []))).toEqual([]);
    deaths(watcher, snapshot(500, army));
    expect(deaths(watcher, snapshot(20, []))).toEqual([]);
    deaths(watcher, snapshot(600, army));
    watcher.reset();
    expect(deaths(watcher, snapshot(601, []))).toEqual([]);
    // And it works again afterwards.
    deaths(watcher, snapshot(602, army));
    expect(deaths(watcher, snapshot(603, []))).toHaveLength(50);
  });

  it("marks a timed structure that ran out, not one destroyed early", () => {
    const bunker = { id: 9, type: EntityType.Building, def: building("drop_bunker") };
    const watcher = new DeathWatcher();
    const run = (ticks: number) => {
      watcher.reset();
      deaths(watcher, snapshot(1, []));
      for (let t = 2; t <= 2 + ticks; t += 1) deaths(watcher, snapshot(t, [bunker]));
      return deaths(watcher, snapshot(3 + ticks, []))[0]?.expired;
    };
    expect(run(20 * 60)).toBe(true);
    expect(run(100)).toBe(false);
  });
});

describe("explosions", () => {
  const live = (size: number, faction: "vanguard" | "verdant" = "vanguard", calm = false) => {
    const sim = new CombatFxSim(seeded());
    sim.reducedMotion = calm;
    sim.explode(0, 0, 0, size as BlastSize, faction);
    return sim;
  };

  it("grows with the size of what died", () => {
    expect(blastSize(EntityType.Unit, unit("vg_rifle_squad"))).toBe(BlastSize.Infantry);
    expect(blastSize(EntityType.Dozer, unit("vg_dozer"))).toBe(BlastSize.Vehicle);
    expect(blastSize(EntityType.Building, building("drop_bunker"))).toBe(BlastSize.Building);
    expect(blastSize(EntityType.Hub, building("hub"))).toBe(BlastSize.Hub);
    const counts = [0, 1, 3, 4].map((s) => live(s).liveCount);
    expect([...counts].sort((a, b) => a - b)).toEqual(counts);
    expect(new Set(counts).size).toBe(4);
    const reach = (s: number) => Math.max(...live(s).smoke.size.subarray(0, live(s).smoke.count));
    expect(reach(4)).toBeGreaterThan(reach(0) * 2);
  });

  it("burns Vanguard machines and bursts Verdant creatures in bio colours", () => {
    const colours = (faction: "vanguard" | "verdant") => {
      const sim = live(2, faction);
      return new Set(Array.from({ length: sim.solid.count }, (_, i) => Math.round((sim.solid.g[i] as number) * 1000)));
    };
    const c = (rgb: readonly number[]) => Math.round((rgb[1] as number) * 1000);
    expect(colours("vanguard").has(c(BLAST_COLORS.vanguard.hot))).toBe(true);
    expect(colours("verdant").has(c(BLAST_COLORS.verdant.hot))).toBe(true);
    expect(colours("verdant").has(c(BLAST_COLORS.vanguard.hot))).toBe(false);
    expect(FACTIONS.verdant.energy).toBe("#c6ff3d");
    expect(LEADERS.terra.signature).toBe("#ffb020");
  });

  it("keeps smoke and dust at or under the readability alpha", () => {
    const sim = live(4);
    sim.impact(0, 1, 0, "explosive", true);
    sim.trail(0, 0, 0, 1, 0);
    sim.crumble(0, 0, 0);
    for (const pool of [sim.smoke, sim.dust]) {
      expect(pool.count).toBeGreaterThan(0);
      for (let i = 0; i < pool.count; i++)
        expect(pool.alpha[i]).toBeLessThanOrEqual(Math.fround(VFX.maxAlphaOverUnits));
    }
  });

  it("is over within a few seconds", () => {
    const sim = live(4);
    for (let i = 0; i < 60; i++) sim.update(0.05, () => 0);
    expect(sim.liveCount).toBe(0);
  });
});

describe("limits", () => {
  it("starts no more than the cap of bright flashes in any second", () => {
    const gate = new FlashGate(MAX_FLASHES_PER_SECOND);
    const started: number[] = [];
    for (let t = 0; t < 3; t += 0.01) if (gate.tryStart(t)) started.push(t);
    for (const s of started)
      expect(started.filter((o) => o >= s && o < s + 0.999).length).toBeLessThanOrEqual(MAX_FLASHES_PER_SECOND);
    expect(started.length).toBeGreaterThanOrEqual(8);
  });

  it("caps the glows of many explosions and shots at once", () => {
    const sim = new CombatFxSim(seeded());
    for (let i = 0; i < 20; i++) sim.explode(i, 0, 0, BlastSize.Vehicle, "vanguard");
    // Two glows a flash.
    expect(sim.glow.count).toBe(MAX_FLASHES_PER_SECOND * 2);
    sim.clear();
    for (let i = 0; i < 200; i++) sim.muzzle(0, 0, 0, "ballistic", false);
    expect(sim.glow.count).toBe(MAX_GLINTS_PER_SECOND * 2);
  });

  it("never holds more particles than the low tier allows, whatever happens", () => {
    const juice = 512;
    const pools = Object.values(FX_CAPACITY).reduce((a, b) => a + b, 0);
    expect(pools + juice + MAX_TRACERS).toBeLessThanOrEqual(MAX_LIVE_PARTICLES);
    const sim = new CombatFxSim(seeded());
    for (let i = 0; i < 500; i++) {
      sim.explode(i, 0, 0, BlastSize.Hub, i % 2 ? "verdant" : "vanguard");
      sim.impact(i, 1, 0, "explosive", true);
      sim.trail(i, 0, 0, 1, 0);
    }
    expect(sim.liveCount).toBeLessThanOrEqual(pools);
    expect(sim.smoke.count).toBe(FX_CAPACITY.smoke);
    expect(sim.solid.count).toBe(FX_CAPACITY.solid);
  });

  it("makes room in a full pool by dropping the smallest, then the oldest", () => {
    const pool = new ParticlePool(3, 0);
    const spawn = (size: number, x: number) =>
      pool.spawn(
        {
          x,
          y: 0,
          z: 0,
          vx: 0,
          vy: 0,
          vz: 0,
          size,
          life: 9,
          delay: 0,
          gravity: 0,
          drag: 0,
          alpha: 1,
          color: [1, 1, 1],
          stretch: 1,
        },
        0,
      );
    spawn(2, 1);
    spawn(1, 2);
    pool.update(1);
    spawn(1, 3);
    expect(spawn(3, 4)).toBe(true);
    expect([...pool.x.subarray(0, 3)].sort()).toEqual([1, 3, 4]);
    expect(spawn(0.5, 5)).toBe(false);
    expect(pool.count).toBe(3);
  });
});

describe("reduced motion", () => {
  it("has no flashes or glows, and fewer, fainter pieces", () => {
    const run = (calm: boolean) => {
      const sim = new CombatFxSim(seeded());
      sim.reducedMotion = calm;
      sim.explode(0, 0, 0, BlastSize.Building, "vanguard");
      sim.muzzle(0, 0, 0, "energy", true);
      sim.impact(0, 0, 0, "explosive", true);
      return sim;
    };
    const full = run(false);
    const calm = run(true);
    expect(full.glow.count).toBeGreaterThan(0);
    expect(calm.glow.count).toBe(0);
    expect(calm.liveCount).toBeLessThan(full.liveCount / 2);
    expect(Math.max(...calm.smoke.alpha)).toBeLessThan(Math.max(...full.smoke.alpha));
    expect(Math.max(...calm.ring.alpha)).toBeLessThan(Math.max(...full.ring.alpha));
  });
});

describe("shots", () => {
  const shot: ShotEvent = {
    type: "shot",
    attacker: 1,
    attackerType: EntityType.Unit,
    def: unit("vg_rocket_team"),
    player: 1,
    x: 10 * 65536,
    y: 10 * 65536,
    toX: 24 * 65536,
    toY: 10 * 65536,
    target: 2,
    lobbed: false,
    flightTicks: 6,
  };
  const drawn = (sees: () => boolean) => {
    const vfx = new CombatVfx(new Scene());
    vfx.fire(shot, 1, () => 0);
    const empty = new Int32Array(SNAPSHOT_INTS);
    const interp = new EntityInterpolator();
    interp.update(empty, empty, 1);
    vfx.update(0.05, empty, interp, () => 0, null, undefined, 4, sees);
    return vfx;
  };

  it("leaves from the end of the barrel, towards the target", () => {
    const vfx = drawn(() => true);
    // The muzzle is a little way towards the target.
    expect(vfx.muzzle.x).toBeCloseTo(10.6);
    expect(vfx.tracers.x1[0]).toBe(24);
    expect(vfx.tracerMesh.count).toBe(1);
  });

  it("is not drawn over ground the player cannot see", () => {
    expect(drawn(() => false).tracerMesh.visible).toBe(false);
  });

  it("colours hits by damage type, and bursts explosive ones wider", () => {
    expect(damageTypeOf(EntityType.Unit, unit("vg_rocket_team"))).toBe("explosive");
    expect(damageTypeOf(EntityType.Unit, unit("vg_rifle_squad"))).toBe("ballistic");
    expect(damageTypeOf(EntityType.Building, building("seed_pod"))).toBe("acid");
    const hit = (type: "ballistic" | "explosive" | "energy" | "acid") => {
      const sim = new CombatFxSim(seeded());
      sim.impact(0, 0, 0, type, false);
      return sim;
    };
    expect(
      new Set(["ballistic", "explosive", "energy", "acid"].map((t) => HIT_COLORS[t as "acid"].glow.join())).size,
    ).toBe(4);
    expect(hit("acid").glow.g[0]).toBeCloseTo(HIT_COLORS.acid.glow[1], 5);
    expect(hit("explosive").glow.size[0]).toBeGreaterThan(hit("ballistic").glow.size[0] as number);
    expect(hit("explosive").smoke.count).toBeGreaterThan(0);
    expect(hit("ballistic").smoke.count).toBe(0);
  });
});

describe("vehicle dust", () => {
  const drive = (def: number, onWater = false) => {
    const trails = new DustTrails();
    const interp = new EntityInterpolator();
    let puffs = 0;
    for (let i = 0; i <= 20; i++) {
      const s = snapshot(i, [{ id: 1, def, x: 10 + i * 0.5, z: 10 }]);
      interp.update(s, s, 1);
      trails.observe(
        s,
        interp,
        () => onWater,
        (x) => {
          expect(x).toBeLessThan(10 + i * 0.5);
          puffs++;
        },
      );
    }
    return puffs;
  };

  it("puffs behind a driving ground vehicle", () => {
    const puffs = drive(unit("vg_dozer"));
    expect(puffs).toBeGreaterThanOrEqual(Math.floor(10 / DUST_SPACING_M) - 3);
  });

  it("raises none for infantry or aircraft, or on water", () => {
    expect(drive(unit("vg_rifle_squad"))).toBe(0);
    expect(drive(UNITS.findIndex((u) => u.armor === "air"))).toBe(0);
    expect(drive(unit("vg_dozer"), true)).toBe(0);
  });

  it("raises none for a parked vehicle or a jump", () => {
    const trails = new DustTrails();
    const interp = new EntityInterpolator();
    let puffs = 0;
    for (const x of [10, 10, 10, 80, 80]) {
      const s = snapshot(1, [{ id: 1, def: unit("vg_dozer"), x }]);
      interp.update(s, s, 1);
      trails.observe(
        s,
        interp,
        () => false,
        () => puffs++,
      );
    }
    expect(puffs).toBe(0);
  });
});

describe("CombatFx", () => {
  const setup = () => {
    const scene = new Scene();
    const fx = new CombatFx(scene, { factionOf: () => 0, onWater: () => false, rand: seeded() });
    const meshes = scene.children as InstancedMesh[];
    const frame = (s: Int32Array) => {
      const interp = new EntityInterpolator();
      interp.update(s, s, 1);
      const camera = new PerspectiveCamera();
      const fog = new FogView();
      fx.update({ dt: 0.016, all: s, shown: s, interp, ground: () => 0, fog, camera, reducedMotion: false });
    };
    return { fx, meshes, frame };
  };

  it("draws nothing when idle and at most four meshes in a fight", () => {
    const { meshes, frame } = setup();
    expect(meshes).toHaveLength(4);
    frame(snapshot(1, [{ id: 1, def: unit("vg_dozer") }]));
    expect(meshes.filter((m) => m.visible)).toEqual([]);
    frame(snapshot(2, []));
    frame(snapshot(3, []));
    expect(meshes.filter((m) => m.visible).length).toBeGreaterThan(1);
  });

  it("clears everything, and does not explode what vanished while it was not looking", () => {
    const { fx, meshes, frame } = setup();
    frame(snapshot(1, [{ id: 1 }, { id: 2 }]));
    frame(snapshot(2, [{ id: 2 }]));
    expect(fx.sim.liveCount).toBeGreaterThan(0);
    fx.clear();
    expect(fx.sim.liveCount).toBe(0);
    expect(meshes.filter((m) => m.visible)).toEqual([]);
    frame(snapshot(3, []));
    expect(fx.sim.liveCount).toBe(0);
  });

  it("emits subtle welding sparks on Dozer fieldRepair and suppresses glows under reduced motion", () => {
    const full = new CombatFxSim(seeded());
    full.repair(10, 1, 10);
    expect(full.glow.count).toBe(1);
    expect(full.solid.count).toBe(4);

    const calm = new CombatFxSim(seeded());
    calm.reducedMotion = true;
    calm.repair(10, 1, 10);
    expect(calm.glow.count).toBe(0);
    expect(calm.solid.count).toBe(2);
  });
});
