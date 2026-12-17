import type { BuildingDef, Effect, Leader, Power, UnitDef } from "@faultline/content";
import { round, type Table } from "../table.ts";
import type { ContentModule } from "./load.ts";

export const TABLE_NAMES = ["leaders", "powers", "units", "buildings", "disasters", "matrix"] as const;
export type TableName = (typeof TABLE_NAMES)[number];

const sec = (ticks: number) => round(ticks / 20, 2);

export function effectSummary(e: Effect): string {
  const sh = e.shape;
  const shape =
    sh.kind === "circle"
      ? `r${sh.radiusM}m`
      : sh.kind === "square"
        ? `sq${sh.halfSizeM * 2}m`
        : sh.kind === "line"
          ? `line${sh.lengthM}x${sh.widthM}m`
          : "global";
  const delay = e.delayTicks ? ` @+${sec(e.delayTicks)}s` : "";
  switch (e.kind) {
    case "terraform":
      return `terraform ${e.delta > 0 ? "+" : ""}${e.delta} ${shape}${delay}`;
    case "setTerrain":
      return `setTerrain ${e.terrain} ${shape} ${e.ticks ? `${sec(e.ticks)}s` : "perm"}${delay}`;
    case "damage":
      return `damage ${e.amount} ${e.target}/${e.affects} ${shape}${delay}`;
    case "status":
      return `status ${e.status}(${e.magnitude}) ${sec(e.ticks)}s ${e.affects} ${shape}${delay}`;
    case "spawn":
      return `spawn ${e.count}x ${e.what}${delay}`;
  }
}

export function leadersTable(leaders: readonly Leader[]): Table {
  return {
    title: "Leaders",
    columns: ["id", "name", "title", "faction", "playstyle", "power1", "power2", "power3", "ultimate", "passive"],
    rows: leaders.map((l) => [
      l.id,
      l.name,
      l.title,
      l.faction,
      l.playstyle,
      l.powers[0],
      l.powers[1],
      l.powers[2],
      l.ultimate,
      l.passive.description,
    ]),
  };
}

export function powersTable(powers: readonly Power[]): Table {
  return {
    title: "Powers",
    columns: [
      "id",
      "leader",
      "slot",
      "cooldown_s",
      "ce",
      "telegraph_s",
      "unlock_lp",
      "targeting",
      "range_m",
      "effects",
    ],
    rows: powers.map((p) => [
      p.id,
      p.leader,
      p.slot === 3 ? "ult" : p.slot + 1,
      sec(p.cooldownTicks),
      p.ceCost,
      sec(p.telegraphTicks),
      p.unlockLp,
      p.targeting,
      p.rangeM,
      p.effects.map(effectSummary).join("; "),
    ]),
  };
}

/** Units with derived balance columns (DPS, per-cost efficiency). */
export function unitsTable(units: readonly UnitDef[]): Table {
  return {
    title: "Units",
    columns: [
      "id",
      "faction",
      "role",
      "tier",
      "cost",
      "pop",
      "build_s",
      "hp",
      "armor",
      "dmg",
      "dmg_type",
      "attack_s",
      "dps",
      "range_m",
      "sight_m",
      "speed_mps",
      "hp_per_100",
      "dps_per_100",
      "producer",
    ],
    rows: units.map((u) => {
      const dps = u.attackTicks > 0 ? (u.damage * 20) / u.attackTicks : 0;
      return [
        u.id,
        u.faction,
        u.role,
        u.tier,
        u.costSupply,
        u.pop,
        sec(u.buildTicks),
        u.hp,
        u.armor,
        u.damage,
        u.damageType,
        sec(u.attackTicks),
        round(dps),
        u.rangeM,
        u.sightM,
        round(u.speedCmps / 100),
        round((u.hp * 100) / u.costSupply, 1),
        round((dps * 100) / u.costSupply),
        u.producedAt,
      ];
    }),
  };
}

export function buildingsTable(buildings: readonly BuildingDef[]): Table {
  return {
    title: "Buildings",
    columns: [
      "id",
      "name",
      "slot",
      "buildable",
      "cost",
      "build_s",
      "hp",
      "supply_per_s",
      "pop_cap",
      "produces",
      "role",
    ],
    rows: buildings.map((b) => [
      b.id,
      b.name,
      b.slot,
      b.buildable,
      b.costSupply,
      sec(b.buildTicks),
      b.hp,
      b.supplyPerSecond,
      b.popCap,
      (b.produces ?? []).join(" "),
      b.role,
    ]),
  };
}

export function disastersTable(c: ContentModule): Table {
  return {
    title: "Disasters",
    columns: ["id", "name", "light", "warning_s", "duration_s", "weight", "safe_radius_m", "biomes", "effects"],
    rows: c.DISASTERS.map((d) => [
      d.id,
      d.name,
      d.light,
      sec(d.warningTicks),
      sec(d.durationTicks),
      d.weight,
      d.hubSafeRadiusM,
      d.biomes.join(" "),
      d.effects.map(effectSummary).join("; "),
    ]),
  };
}

export function matrixTable(c: ContentModule): Table {
  const armors = ["infantry", "vehicle", "air", "structure"] as const;
  return {
    title: "Damage matrix (% by damage type vs armor)",
    columns: ["damage_type", ...armors],
    rows: Object.entries(c.DAMAGE_MATRIX).map(([t, row]) => [t, ...armors.map((a) => row[a])]),
  };
}

export function contentTable(c: ContentModule, name: TableName): Table {
  switch (name) {
    case "leaders":
      return leadersTable(c.LEADERS);
    case "powers":
      return powersTable(c.POWERS);
    case "units":
      return unitsTable(c.UNITS);
    case "buildings":
      return buildingsTable(c.BUILDINGS);
    case "disasters":
      return disastersTable(c);
    case "matrix":
      return matrixTable(c);
  }
}
