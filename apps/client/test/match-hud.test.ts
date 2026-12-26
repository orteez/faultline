import { POWERS, RULES, UNITS } from "@faultline/content";
import {
  CORRODED_DAMAGE_BONUS_PCT,
  ENTRENCH_DAMAGE_REDUCTION_PCT,
  FIELD_REPAIR_HP,
  type MatchStateHub,
  type MatchStatePayload,
  type MatchStatePlayer,
  type MatchStateSocket,
  NO_ENTITY,
  SLOTS_PER_HUB,
} from "@faultline/sim";
import { describe, expect, it } from "vitest";
import {
  describeUnitTrait,
  findBestProducer,
  findFreeSocket,
  findPlayerHub,
  formatControlSummary,
  formatMatchClock,
  formatUnitTooltip,
  powerAvailability,
  unitTraitTags,
} from "../src/ui/match-hud.ts";

function emptySockets(): MatchStateSocket[] {
  return Array.from({ length: SLOTS_PER_HUB }, (_, slot) => ({
    slot,
    entityId: NO_ENTITY,
    buildingId: null,
    buildLeft: 0,
    prodQueue: [],
    prodProgress: 0,
  }));
}

function makeHub(overrides: Partial<MatchStateHub> = {}): MatchStateHub {
  return {
    id: 1,
    owner: 0,
    x: 40,
    y: 40,
    hp: 4000,
    maxHp: 4000,
    buildLeft: 0,
    sockets: emptySockets(),
    ...overrides,
  };
}

function makePlayer(overrides: Partial<MatchStatePlayer> = {}): MatchStatePlayer {
  return {
    slot: 0,
    team: 0,
    faction: 0,
    leader: "terra",
    supply: 400,
    power: 1,
    popUsed: 10,
    popCap: 50,
    tier: 1,
    upgradeLeft: 0,
    lp: 2,
    ce: 55,
    cooldownUntil: [0, 0, 0, 0],
    eliminated: false,
    aiControlled: false,
    ...overrides,
  };
}

function makeMatchState(overrides: Partial<MatchStatePayload> = {}): MatchStatePayload {
  return {
    tick: 1200,
    holdSince: [-1, -1, -1, -1, -1, -1, -1, -1],
    outcome: null,
    players: [makePlayer(), makePlayer({ slot: 1, team: 1, faction: 1, leader: "sylva" })],
    hubs: [],
    controlPoints: [],
    pendingPowers: [],
    sweeps: [],
    pads: [],
    activeDisaster: null,
    ...overrides,
  };
}

describe("match-hud pure helpers", () => {
  it("findPlayerHub prefers a completed hub and falls back to an under-construction hub", () => {
    const building = makeHub({ id: 10, owner: 0, buildLeft: 120 });
    const ready = makeHub({ id: 11, owner: 0, buildLeft: 0 });
    const enemy = makeHub({ id: 12, owner: 1, buildLeft: 0 });

    expect(findPlayerHub(makeMatchState({ hubs: [enemy, building, ready] }), 0)?.id).toBe(11);
    expect(findPlayerHub(makeMatchState({ hubs: [enemy, building] }), 0)?.id).toBe(10);
    expect(findPlayerHub(makeMatchState({ hubs: [enemy] }), 0)).toBeNull();
  });

  it("findFreeSocket separates sockets (0..4) from turret slots (5..8)", () => {
    const sockets = emptySockets();
    const hub = makeHub({ sockets });
    expect(findFreeSocket(hub, "socket")).toBe(0);
    expect(findFreeSocket(hub, "turret")).toBe(5);

    for (let i = 0; i < 3; i++) {
      const s = sockets[i];
      if (s) {
        s.entityId = 100 + i;
        s.buildingId = "reactor";
      }
    }
    expect(findFreeSocket(hub, "socket")).toBe(3);

    for (let i = 3; i < 5; i++) {
      const s = sockets[i];
      if (s) {
        s.entityId = 100 + i;
        s.buildingId = "barracks";
      }
    }
    expect(findFreeSocket(hub, "socket")).toBe(-1);
    expect(findFreeSocket(hub, "turret")).toBe(5);

    for (let i = 5; i < SLOTS_PER_HUB; i++) {
      const s = sockets[i];
      if (s) {
        s.entityId = 200 + i;
        s.buildingId = "turret_ground";
      }
    }
    expect(findFreeSocket(hub, "turret")).toBe(-1);
  });

  it("findFreeSocket returns -1 when socket entries are absent", () => {
    const hub = makeHub({ sockets: [] });
    expect(findFreeSocket(hub, "socket")).toBe(-1);
    expect(findFreeSocket(hub, "turret")).toBe(-1);
  });

  it("findBestProducer selects the completed producer with the shortest queue", () => {
    const sockets = emptySockets();
    sockets[0] = {
      slot: 0,
      entityId: 20,
      buildingId: "barracks",
      buildLeft: 50,
      prodQueue: [],
      prodProgress: 0,
    };
    sockets[1] = {
      slot: 1,
      entityId: 21,
      buildingId: "barracks",
      buildLeft: 0,
      prodQueue: ["vg_rifle_squad", "vg_rifle_squad"],
      prodProgress: 10,
    };
    sockets[2] = {
      slot: 2,
      entityId: 22,
      buildingId: "barracks",
      buildLeft: 0,
      prodQueue: ["vg_rocket_team"],
      prodProgress: 0,
    };
    sockets[3] = {
      slot: 3,
      entityId: 23,
      buildingId: "barracks",
      buildLeft: 0,
      prodQueue: ["vg_rifle_squad"],
      prodProgress: 0,
    };

    const hub = makeHub({ sockets });
    // Ignores incomplete socket 0; breaks tie between sockets 2 and 3 by lower slot.
    expect(findBestProducer(hub, "barracks")).toBe(22);
    expect(findBestProducer(hub, "foundry")).toBeNull();
  });

  it("powerAvailability evaluates unlock LP, cooldown seconds, and CE affordability", () => {
    const raiseRidge = POWERS.find((p) => p.id === "terra_raise_ridge");
    const sinkhole = POWERS.find((p) => p.id === "terra_sinkhole");
    const ult = POWERS.find((p) => p.id === "terra_tectonic_shift");
    expect(raiseRidge).toBeDefined();
    expect(sinkhole).toBeDefined();
    expect(ult).toBeDefined();
    if (!raiseRidge || !sinkhole || !ult) return;

    const p = makePlayer({ lp: 2, ce: 55, cooldownUntil: [0, 241, 0, 0] });

    // Slot 0: unlocked (lp 2 >= 1), ready (0 <= 200), afford (ce 55 >= 50)
    expect(powerAvailability(p, raiseRidge, 200)).toEqual({
      unlocked: true,
      ready: true,
      afford: true,
      cooldownSec: 0,
    });

    // Slot 1: unlocked (lp 2 >= 2), on cooldown (41 ticks => ceil(41/20) = 3s), cannot afford (55 < 60)
    expect(powerAvailability(p, sinkhole, 200)).toEqual({
      unlocked: true,
      ready: false,
      afford: false,
      cooldownSec: 3,
    });

    // Slot 3: locked (lp 2 < 6), ready, cannot afford (55 < 100)
    expect(powerAvailability(p, ult, 200)).toEqual({
      unlocked: false,
      ready: true,
      afford: false,
      cooldownSec: 0,
    });
  });

  it("formatMatchClock formats 20 Hz ticks as MM:SS", () => {
    expect(formatMatchClock(-50)).toBe("00:00");
    expect(formatMatchClock(0)).toBe("00:00");
    expect(formatMatchClock(19)).toBe("00:00");
    expect(formatMatchClock(20)).toBe("00:01");
    expect(formatMatchClock(125 * 20)).toBe("02:05");
    expect(formatMatchClock(3661 * 20)).toBe("61:01");
  });

  it("formatControlSummary counts teams and computes hold countdown", () => {
    const holdTicks = RULES.win.holdTicks;
    const late = RULES.sim.controlWinAfterTick;
    const state = makeMatchState({
      tick: late + 5000,
      holdSince: [-1, late + 4600, -1, -1, -1, -1, -1, -1],
      controlPoints: [
        { index: 0, x: 50, y: 50, radius: 12, ownerTeam: 0, capTeam: 255, progressPct: 0 },
        { index: 1, x: 100, y: 50, radius: 12, ownerTeam: 1, capTeam: 255, progressPct: 0 },
        { index: 2, x: 150, y: 50, radius: 12, ownerTeam: 1, capTeam: 255, progressPct: 0 },
        { index: 3, x: 200, y: 50, radius: 12, ownerTeam: 1, capTeam: 255, progressPct: 0 },
        { index: 4, x: 128, y: 128, radius: 12, ownerTeam: 255, capTeam: 0, progressPct: 40 },
      ],
    });

    const summary = formatControlSummary(state, 0);
    expect(summary).toEqual({
      mine: 1,
      enemy: 3,
      neutral: 1,
      holdingTeam: 1,
      holdSec: Math.ceil((holdTicks - 400) / 20),
    });

    const noHold = formatControlSummary(
      makeMatchState({
        tick: 100,
        holdSince: [-1, -1, -1, -1, -1, -1, -1, -1],
        controlPoints: [
          { index: 0, x: 50, y: 50, radius: 12, ownerTeam: 0, capTeam: 255, progressPct: 0 },
          { index: 1, x: 100, y: 50, radius: 12, ownerTeam: 255, capTeam: 255, progressPct: 0 },
        ],
      }),
      0,
    );
    expect(noHold).toEqual({ mine: 1, enemy: 0, neutral: 1, holdSec: null, holdingTeam: null });

    // Before the sim lets a hold win, the clock counts to that moment, not down to 0.
    const early = formatControlSummary(
      makeMatchState({ tick: 4600 + holdTicks + 50, holdSince: [4600, -1, -1, -1, -1, -1, -1, -1] }),
      0,
    );
    expect(early.holdingTeam).toBe(0);
    expect(early.holdSec).toBe(Math.ceil((RULES.sim.controlWinAfterTick - (4600 + holdTicks + 50)) / 20));
  });

  it("surfaces Vanguard and Verdant mechanical traits in unit tags and tooltips", () => {
    const unitById = (id: string) => {
      const def = UNITS.find((u) => u.id === id);
      if (!def) throw new Error(`missing unit ${id}`);
      return def;
    };

    expect(describeUnitTrait("capturer")).toBeNull();
    expect(unitTraitTags(unitById("vg_rifle_squad"))).toEqual(["Dug-In"]);
    expect(unitTraitTags(unitById("vg_dozer"))).toEqual(["Field Repair"]);
    expect(unitTraitTags(unitById("vg_hammer_tank"))).toEqual(["Concussive"]);
    expect(unitTraitTags(unitById("vd_thorn_swarm"))).toEqual(["Bio-Regen"]);
    expect(unitTraitTags(unitById("vd_carapace"))).toEqual(["Bio-Regen", "Corrosive"]);

    const rifleTip = formatUnitTooltip(unitById("vg_rifle_squad"));
    expect(rifleTip).toContain("Rifle squad · T1 · 100 Supply");
    expect(rifleTip).toContain(`Dug-In: after 2s still, −${ENTRENCH_DAMAGE_REDUCTION_PCT}% damage taken & +2m range`);

    const dozerTip = formatUnitTooltip(unitById("vg_dozer"));
    expect(dozerTip).toContain("Terraformer");
    expect(dozerTip).toContain(`Field Repair: while idle, repairs nearby vehicle/structure (+${FIELD_REPAIR_HP} HP/s)`);

    const carapaceTip = formatUnitTooltip(unitById("vd_carapace"));
    expect(carapaceTip).toContain("Bio-Regen:");
    expect(carapaceTip).toContain(`Corrosive Acid: hits corrode targets (+${CORRODED_DAMAGE_BONUS_PCT}% damage taken`);
  });
});
