import { BUILDINGS, POWERS, UNITS } from "@faultline/content";
import {
  EntityType,
  type MatchStateHub,
  type MatchStatePayload,
  type MatchStatePlayer,
  NO_ENTITY,
  SLOTS_PER_HUB,
  SNAPSHOT_HEADER,
  SNAPSHOT_STRIDE,
  SnapField,
} from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { hudKey } from "../src/input/hud-hotkeys.ts";
import { AlertTracker } from "../src/ui/alerts.ts";
import { fightHeights, heightReadout, selectionHeight } from "../src/ui/high-ground.ts";
import { buildBlocker, powerBlocker, trainBlocker } from "../src/ui/match-hud.ts";
import { MatchStatsCollector } from "../src/ui/match-stats.ts";
import { difficultyUrl, wantsStartCard } from "../src/ui/start-card.ts";

interface Ent {
  id: number;
  type?: number;
  owner?: number;
  x?: number;
  hp?: number;
  target?: number;
}

function snap(tick: number, ents: Ent[]): Int32Array {
  const out = new Int32Array(SNAPSHOT_HEADER + ents.length * SNAPSHOT_STRIDE);
  out[0] = tick;
  out[1] = ents.length;
  ents.forEach((e, i) => {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    out[o + SnapField.Id] = e.id;
    out[o + SnapField.Type] = e.type ?? EntityType.Unit;
    out[o + SnapField.Owner] = e.owner ?? 0;
    out[o + SnapField.X] = (e.x ?? 1) * 65536;
    out[o + SnapField.Y] = 65536;
    out[o + SnapField.Hp] = e.hp ?? 100;
    out[o + SnapField.TargetId] = e.target ?? NO_ENTITY;
  });
  return out;
}

function player(overrides: Partial<MatchStatePlayer> = {}): MatchStatePlayer {
  return {
    slot: 0,
    team: 0,
    faction: 0,
    leader: "terra",
    supply: 0,
    power: 0,
    popUsed: 0,
    popCap: 40,
    tier: 1,
    upgradeLeft: 0,
    lp: 0,
    ce: 0,
    cooldownUntil: [0, 0, 0, 0],
    eliminated: false,
    aiControlled: false,
    ...overrides,
  };
}

function state(tick: number, me: Partial<MatchStatePlayer> = {}, holdSince = [-1, -1]): MatchStatePayload {
  return {
    tick,
    holdSince,
    outcome: null,
    players: [player(me)],
    hubs: [],
    controlPoints: [],
    pendingPowers: [],
    pads: [],
    activeDisaster: null,
    sweeps: [],
  };
}

const hub: MatchStateHub = {
  id: 1,
  owner: 0,
  x: 0,
  y: 0,
  hp: 100,
  maxHp: 100,
  buildLeft: 0,
  sockets: Array.from({ length: SLOTS_PER_HUB }, (_, slot) => ({
    slot,
    entityId: NO_ENTITY,
    buildingId: null,
    buildLeft: 0,
    prodQueue: [],
    prodProgress: 0,
  })),
};

describe("command card hotkeys", () => {
  it("casts with Z X C V and takes digits only while a menu is open", () => {
    expect(hudKey("KeyC", "off")).toEqual({ type: "power", slot: 2 });
    expect(hudKey("Digit3", "off")).toBeNull();
    expect(hudKey("Escape", "off")).toBeNull();
    expect(hudKey("KeyB", "off")).toEqual({ type: "menu", menu: "build" });
    expect(hudKey("KeyB", "build")).toEqual({ type: "menu", menu: "off" });
    expect(hudKey("Digit3", "build")).toEqual({ type: "item", index: 2 });
    expect(hudKey("KeyU", "train")).toBeNull();
    expect(hudKey("Escape", "train")).toEqual({ type: "menu", menu: "off" });
  });
});

describe("why a button is disabled", () => {
  const barracks = BUILDINGS.find((b) => b.id === "barracks");
  const rifle = UNITS.find((u) => u.id === "rifle_squad") ?? UNITS[0];
  const power = POWERS.find((p) => p.id === "raise_ridge") ?? POWERS[0];

  it("names the first thing missing", () => {
    if (!barracks || !rifle || !power) throw new Error("content changed");
    expect(buildBlocker(barracks, player({ supply: barracks.costSupply - 30 }), hub, 0)).toBe("Need 30S");
    expect(buildBlocker(barracks, player({ supply: 9999 }), hub, 0)).toBeNull();
    expect(trainBlocker(rifle, player({ supply: 9999 }), false)).toMatch(/^Need /);
    expect(trainBlocker(rifle, player({ supply: 9999, popUsed: 40 }), true)).toBe("Army full");
    expect(powerBlocker(player(), power, 0)).toBe(`At ${power.unlockLp} LP`);
    expect(powerBlocker(player({ lp: 99, ce: 100, cooldownUntil: [40] }), { ...power, slot: 0 }, 0)).toBe("Wait 2s");
    expect(powerBlocker(player({ lp: 99, ce: 100 }), power, 0)).toBeNull();
  });
});

describe("alerts", () => {
  it("warns once per cooldown when the base or units take damage, with the place", () => {
    const tracker = new AlertTracker(0);
    const base = (hp: number): Ent[] => [{ id: 1, type: EntityType.Hub, hp, x: 7 }];
    expect(tracker.update(state(1), snap(1, base(100)))).toEqual([]);
    expect(tracker.update(state(2), snap(2, base(90)))).toEqual([
      { kind: "base", level: "danger", text: "Your base is under attack!", at: [7, 1] },
    ]);
    expect(tracker.update(state(3), snap(3, base(80)))).toEqual([]);
    expect(tracker.update(state(400), snap(400, base(70)))).toHaveLength(1);
  });

  it("says nothing about the enemy's damage", () => {
    const tracker = new AlertTracker(0);
    tracker.update(state(1), snap(1, [{ id: 2, owner: 1, hp: 100 }]));
    expect(tracker.update(state(2), snap(2, [{ id: 2, owner: 1, hp: 1 }]))).toEqual([]);
  });

  it("announces the enemy's hold clock and a newly unlocked power", () => {
    const tracker = new AlertTracker(0);
    tracker.update(state(100), snap(100, []));
    const alerts = tracker.update(state(200, { lp: 1 }, [-1, 0]), snap(200, []));
    expect(alerts.map((a) => a.kind)).toEqual(["enemy-control", "power"]);
    expect(alerts[1]?.text).toContain("press Z");
  });
});

describe("match stats", () => {
  it("counts trained, lost and destroyed units, not the starting army", () => {
    const c = new MatchStatsCollector(0);
    const allied = (owner: number) => owner === 0;
    c.observe(snap(1, [{ id: 1 }, { id: 2, owner: 1 }]), allied);
    c.observe(snap(2, [{ id: 1 }, { id: 2, owner: 1 }, { id: 3 }, { id: 4, type: EntityType.Building }]), allied);
    c.observe(snap(3, [{ id: 3 }, { id: 4, type: EntityType.Building }]), allied);
    expect(c.stats).toMatchObject({ unitsFielded: 1, unitsLost: 1, enemiesDestroyed: 1, buildingsBuilt: 1 });
  });
});

describe("high ground readout", () => {
  // Two cells: the left one low (0), the right one high (3).
  const grid = { width: 2, height: 1, heights: new Uint8Array([0, 3]) };
  const fight = snap(1, [
    { id: 1, x: 3, target: 2 },
    { id: 2, owner: 1, x: 1 },
  ]);

  it("reports who holds the height in a fight", () => {
    expect(fightHeights(fight, grid, 0)).toEqual({ above: 1, below: 0 });
    expect(heightReadout({ above: 1, below: 0 }, null, null)?.text).toContain("+20% range");
    expect(heightReadout({ above: 0, below: 2 }, null, null)?.level).toBe("danger");
  });

  it("compares the cursor with the selection when nobody is fighting", () => {
    expect(selectionHeight(fight, grid, [2])).toBe(0);
    expect(heightReadout({ above: 0, below: 0 }, 0, 3)?.text).toContain("3 higher");
    expect(heightReadout({ above: 0, below: 0 }, 2, 2)).toBeNull();
    expect(heightReadout({ above: 0, below: 0 }, null, 3)).toBeNull();
  });
});

describe("start card", () => {
  it("shows on a bare visit only", () => {
    expect(wantsStartCard(new URLSearchParams("webgl&debug"))).toBe(true);
    expect(wantsStartCard(new URLSearchParams("webgl&ai=easy"))).toBe(false);
    expect(wantsStartCard(new URLSearchParams("match=abc"))).toBe(false);
    expect(difficultyUrl("https://x.test/pr-1/?webgl", "easy")).toBe("https://x.test/pr-1/?webgl=&ai=easy");
  });
});
