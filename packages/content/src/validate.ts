import type { BuildingDef, DisasterDef, Effect, Leader, Power, UnitDef } from "./types.ts";

export interface ContentBundle {
  leaders: readonly Leader[];
  powers: readonly Power[];
  units: readonly UnitDef[];
  buildings: readonly BuildingDef[];
  disasters: readonly DisasterDef[];
}

const TERRAINS = new Set(["grass", "forest", "water", "mud", "bedrock", "crystal"]);
const UNIT_TRAITS = new Set([
  "capturer",
  "antiAirOnly",
  "groundOnly",
  "flying",
  "makesCraters",
  "flattensForest",
  "swimsFloods",
  "entrench",
  "fieldRepair",
  "concussive",
  "bioRegen",
  "corrosive",
]);
const HEX = /^#[0-9A-F]{6}$/;
const ID = /^[a-z][a-z0-9_]*$/;

/** Returns a list of human-readable problems; empty means valid. */
export function validate(c: ContentBundle): string[] {
  const errors: string[] = [];
  const err = (where: string, msg: string) => errors.push(`${where}: ${msg}`);

  // Integers only, everywhere (the sim is integer/fixed-point).
  const walkNumbers = (where: string, v: unknown) => {
    if (typeof v === "number") {
      if (!Number.isInteger(v)) err(where, `non-integer number ${v}`);
    } else if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) walkNumbers(`${where}[${i}]`, v[i]);
    } else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) walkNumbers(`${where}.${k}`, x);
  };
  walkNumbers("content", c);

  // Global id uniqueness.
  const ids = new Set<string>();
  const all: { id: string }[] = [...c.leaders, ...c.powers, ...c.units, ...c.buildings, ...c.disasters];
  for (const x of all) {
    if (!ID.test(x.id)) err(x.id, "id must be snake_case");
    if (ids.has(x.id)) err(x.id, "duplicate id");
    ids.add(x.id);
  }
  const unitIds = new Set(c.units.map((u) => u.id));
  const buildingIds = new Set(c.buildings.map((b) => b.id));
  const powerById = new Map(c.powers.map((p) => [p.id, p]));

  const checkEffect = (where: string, e: Effect) => {
    const sh = e.shape;
    if (sh.kind === "circle" && sh.radiusM <= 0) err(where, "circle radius must be > 0");
    if (sh.kind === "square" && sh.halfSizeM <= 0) err(where, "square size must be > 0");
    if (sh.kind === "line" && (sh.lengthM <= 0 || sh.widthM <= 0)) err(where, "line must have length and width");
    if ((e.delayTicks ?? 0) < 0) err(where, "delayTicks < 0");
    if ((e.kind === "terraform" || e.kind === "damage") && (e.overTicks ?? 0) < 0) err(where, "overTicks < 0");
    switch (e.kind) {
      case "terraform":
        if (e.delta === 0 || Math.abs(e.delta) > 7) err(where, "terraform delta must be ±1..7");
        if (e.fault) {
          if (e.shape.kind !== "line") err(where, "a fault needs a line");
          if (e.fault.gapCells < 1 || e.fault.gapCells >= e.fault.everyCells) err(where, "a fault needs gaps and wall");
        }
        break;
      case "setTerrain":
        if (!TERRAINS.has(e.terrain)) err(where, `unknown terrain ${e.terrain}`);
        for (const t of e.onlyOn ?? []) if (!TERRAINS.has(t)) err(where, `unknown terrain ${t}`);
        if (e.ticks < 0) err(where, "ticks < 0");
        break;
      case "damage":
        if (e.amount <= 0) err(where, "damage amount must be > 0");
        if (e.craterPct !== undefined && (e.craterPct < 0 || e.craterPct > 100)) err(where, "craterPct out of range");
        break;
      case "status":
        if (e.ticks <= 0) err(where, "status ticks must be > 0");
        break;
      case "spawn":
        if (!unitIds.has(e.what) && !buildingIds.has(e.what)) err(where, `spawns unknown ${e.what}`);
        if (e.count <= 0) err(where, "spawn count must be > 0");
        break;
      default:
        err(where, `unknown effect kind ${(e as { kind: string }).kind}`);
    }
  };

  for (const p of c.powers) {
    const w = `power ${p.id}`;
    if (!c.leaders.some((l) => l.id === p.leader)) err(w, `unknown leader ${p.leader}`);
    if (p.effects.length === 0) err(w, "has no effects");
    if (p.cooldownTicks < 20 * 45 || p.cooldownTicks > 20 * 180) err(w, "cooldown must be 45–180 s (GDD)");
    if (p.ceCost <= 0 || p.ceCost > 100) err(w, "ceCost must be 1..100");
    if (p.slot === 3 && p.telegraphTicks < 60) err(w, "ultimates must telegraph ≥ 3 s (GDD)");
    if (p.counter.trim().length === 0) err(w, "every power needs a documented counter");
    // A fault takes its gaps from the disaster stream.
    if (p.effects.some((e) => e.kind === "terraform" && e.fault)) err(w, "faults are for disasters");
    for (let i = 0; i < p.effects.length; i++) checkEffect(`${w}.effects[${i}]`, p.effects[i]);
  }

  for (const l of c.leaders) {
    const w = `leader ${l.id}`;
    if (!HEX.test(l.color)) err(w, "color must be #RRGGBB uppercase");
    if (l.powers.length !== 3) err(w, "needs exactly 3 powers");
    const slots = [...l.powers, l.ultimate];
    for (let slot = 0; slot < slots.length; slot++) {
      const pid = slots[slot];
      const p = powerById.get(pid);
      if (!p) {
        err(w, `unknown power ${pid}`);
        continue;
      }
      if (p.leader !== l.id) err(w, `power ${pid} belongs to ${p.leader}`);
      if (p.slot !== slot) err(w, `power ${pid} is in slot ${p.slot}, expected ${slot}`);
    }
  }
  const factions = new Set(c.leaders.map((l) => l.faction));
  for (const f of factions)
    if (c.leaders.filter((l) => l.faction === f).length !== 3) err(`faction ${f}`, "needs 3 leaders");

  for (const u of c.units) {
    const w = `unit ${u.id}`;
    if (!buildingIds.has(u.producedAt)) err(w, `unknown producer ${u.producedAt}`);
    if (u.hp <= 0 || u.pop <= 0 || u.speedCmps <= 0 || u.costSupply <= 0) err(w, "hp/pop/speed/cost must be > 0");
    if (u.buildTicks < 5 * 20 || u.buildTicks > 15 * 20) err(w, "build time must be 5–15 s (GDD)");
    if (u.role === "super" && u.maxAlive !== 1) err(w, "super units are one at a time");
    for (const tr of u.traits ?? []) if (!UNIT_TRAITS.has(tr)) err(w, `unknown trait ${tr}`);
  }
  // Mirrored roles: every role exists for every faction.
  for (const role of new Set(c.units.map((u) => u.role)))
    for (const f of factions)
      if (!c.units.some((u) => u.role === role && u.faction === f)) err(`role ${role}`, `missing for ${f}`);

  for (const b of c.buildings) {
    const w = `building ${b.id}`;
    if (b.buildable && (b.buildTicks < 8 * 20 || b.buildTicks > 25 * 20)) err(w, "build time must be 8–25 s");
    for (const u of b.produces ?? []) if (!unitIds.has(u)) err(w, `produces unknown ${u}`);
  }

  for (const d of c.disasters) {
    const w = `disaster ${d.id}`;
    if (d.warningTicks <= 0) err(w, "disasters must warn (fairness)");
    if (d.hubSafeRadiusM < 20) err(w, "must keep ≥ 20 m from main hubs");
    if (d.effects.length === 0) err(w, "has no effects");
    if (d.light && d.effects.some((e) => e.kind === "terraform" || e.kind === "setTerrain"))
      err(w, "light events must not change terrain");
    for (let i = 0; i < d.effects.length; i++) checkEffect(`${w}.effects[${i}]`, d.effects[i]);
  }
  return errors;
}
