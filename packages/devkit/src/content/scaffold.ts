/**
 * `fl new <kind> <id>` — appends a typed, validator-clean placeholder entry to the right
 * content file, then re-validates the whole bundle. Idempotent: refuses ids that exist.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BuildingDef, DisasterDef, Faction, Leader, Power, UnitDef, UnitRole } from "@faultline/content";
import { type ContentModule, loadContentFrom } from "./load.ts";

export const SCAFFOLD_KINDS = ["leader", "power", "unit", "building", "disaster"] as const;
export type ScaffoldKind = (typeof SCAFFOLD_KINDS)[number];

export interface ScaffoldOptions {
  contentDir: string;
  name?: string;
  faction?: Faction;
  role?: UnitRole;
  leader?: string;
  slot?: 0 | 1 | 2 | 3;
  dryRun?: boolean;
}

export interface ScaffoldResult {
  kind: ScaffoldKind;
  ids: string[];
  files: string[];
  /** Source text that was (or would be, with dryRun) inserted, per file. */
  snippets: Record<string, string>;
  /** Validator messages introduced by this scaffold (pre-existing problems excluded). */
  newProblems: string[];
  nextSteps: string[];
}

export class ScaffoldError extends Error {
  override name = "ScaffoldError";
}

const ID = /^[a-z][a-z0-9_]*$/;
const FACTIONS: readonly Faction[] = ["vanguard", "verdant"];
const ROLES: readonly UnitRole[] = [
  "starterInfantry",
  "antiVehicleInfantry",
  "terraformer",
  "scout",
  "mainTank",
  "antiAir",
  "aircraft",
  "artillery",
  "super",
];
export const TODO_MARK = "// TODO(fl new): placeholder values — tune, then delete this comment.";

const titleCase = (id: string) =>
  id
    .split("_")
    .filter(Boolean)
    .map((w, i) => (i === 0 ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");

// ------------------------------------------------------------------ templates

export function unitTemplate(id: string, o: ScaffoldOptions): UnitDef {
  const role = o.role ?? "starterInfantry";
  if (!ROLES.includes(role)) throw new ScaffoldError(`unknown role "${role}" (one of: ${ROLES.join(", ")})`);
  const infantry = role === "starterInfantry" || role === "antiVehicleInfantry";
  const air = role === "aircraft";
  const u: UnitDef = {
    id,
    name: o.name ?? titleCase(id),
    faction: o.faction ?? "vanguard",
    role,
    tier: role === "super" ? 3 : role === "mainTank" || role === "artillery" || air ? 2 : 1,
    costSupply: 100,
    pop: infantry ? 4 : 3,
    buildTicks: 160,
    producedAt: infantry ? "barracks" : air ? "airpad" : "foundry",
    hp: 200,
    armor: infantry ? "infantry" : air ? "air" : "vehicle",
    damage: role === "terraformer" ? 0 : 10,
    damageType: role === "antiVehicleInfantry" ? "explosive" : "ballistic",
    attackTicks: role === "terraformer" ? 0 : 20,
    rangeM: role === "terraformer" ? 0 : 20,
    sightM: 26,
    speedCmps: 400,
  };
  if (role === "terraformer") u.canTerraform = true;
  if (role === "super") u.maxAlive = 1;
  return u;
}

export function buildingTemplate(id: string, o: ScaffoldOptions): BuildingDef {
  return {
    id,
    name: o.name ?? titleCase(id),
    slot: "socket",
    costSupply: 100,
    buildTicks: 200,
    hp: 800,
    role: "TODO: one-line description of what this building does",
    buildable: true,
  };
}

export function powerTemplate(id: string, leader: string, slot: 0 | 1 | 2 | 3, name?: string): Power {
  const ult = slot === 3;
  return {
    id,
    leader,
    name: name ?? titleCase(id),
    description: "TODO: player-facing description.",
    slot,
    cooldownTicks: ult ? 3600 : 1200,
    ceCost: ult ? 100 : 25,
    telegraphTicks: ult ? 60 : 0,
    unlockLp: ult ? 6 : slot + 1,
    targeting: "point",
    rangeM: 40,
    effects: [
      {
        kind: "status",
        shape: { kind: "circle", radiusM: 8 },
        status: "slow",
        magnitude: 20,
        ticks: 100,
        affects: "enemy",
      },
    ],
    counter: "TODO: how the opponent answers this power (design rule: every power has a counter).",
  };
}

export function leaderTemplate(id: string, o: ScaffoldOptions): { leader: Leader; powers: Power[] } {
  const faction = o.faction ?? "vanguard";
  const pid = (s: string) => `${id}_${s}`;
  const leader: Leader = {
    id,
    name: o.name ?? titleCase(id),
    title: "the TODO",
    faction,
    playstyle: "TODO",
    passive: { description: "TODO: passive description.", modifiers: [] },
    powers: [pid("power1"), pid("power2"), pid("power3")],
    ultimate: pid("ultimate"),
    color: "#888888",
  };
  const powers = [
    powerTemplate(pid("power1"), id, 0),
    powerTemplate(pid("power2"), id, 1),
    powerTemplate(pid("power3"), id, 2),
    powerTemplate(pid("ultimate"), id, 3),
  ];
  return { leader, powers };
}

export function disasterTemplate(id: string, o: ScaffoldOptions): DisasterDef {
  return {
    id,
    name: o.name ?? titleCase(id),
    light: true,
    warningTicks: 200,
    durationTicks: 400,
    warning: "TODO: what players see and hear during the warning",
    effects: [
      {
        kind: "status",
        shape: { kind: "circle", radiusM: 30 },
        status: "slow",
        magnitude: 20,
        ticks: 400,
        affects: "all",
      },
    ],
    hubSafeRadiusM: 20,
    weight: 1,
    biomes: ["canyon"],
  };
}

// ------------------------------------------------------------------ TS literal printer

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const INLINE_MAX = 96;

/** Prints a JSON-like value as TS source in the repo's Biome style. Tick fields use the files' `s()` helper. */
export function toTs(value: unknown, indent: number, useSeconds: boolean, key = "", top = true): string {
  if (typeof value === "number") {
    if (useSeconds && /Ticks$/.test(key) && value > 0 && value % 20 === 0) return `s(${value / 20})`;
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean" || value === null) return String(value);
  const pad = "  ".repeat(indent + 1);
  const end = "  ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const inline = `[${value.map((v) => toTs(v, 0, useSeconds, key, false)).join(", ")}]`;
    if (!inline.includes("\n") && inline.length <= INLINE_MAX) return inline;
    return `[\n${value.map((v) => `${pad}${toTs(v, indent + 1, useSeconds, key, false)},`).join("\n")}\n${end}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  const k = (name: string) => (IDENT.test(name) ? name : JSON.stringify(name));
  if (!top) {
    const inline = `{ ${entries.map(([n, v]) => `${k(n)}: ${toTs(v, 0, useSeconds, n, false)}`).join(", ")} }`;
    if (entries.length === 0) return "{}";
    if (!inline.includes("\n") && inline.length <= INLINE_MAX) return inline;
  }
  return `{\n${entries.map(([n, v]) => `${pad}${k(n)}: ${toTs(v, indent + 1, useSeconds, n, false)},`).join("\n")}\n${end}}`;
}

// ------------------------------------------------------------------ file editing

/** Inserts `entries` before the closing `];` of `export const <arrayName>` in `source`. */
export function insertIntoArray(
  source: string,
  arrayName: string,
  entries: readonly unknown[],
): { source: string; text: string } {
  const start = source.search(new RegExp(`export const ${arrayName}\\b[^=]*=\\s*\\[`));
  if (start < 0) throw new ScaffoldError(`could not find \`export const ${arrayName} = [\``);
  const close = source.indexOf("\n];", start);
  if (close < 0) throw new ScaffoldError(`could not find the closing \`];\` of ${arrayName}`);
  const useSeconds = /\nconst s = \(/.test(source);
  const text = entries.map((e) => `  ${TODO_MARK}\n  ${toTs(e, 1, useSeconds)},`).join("\n");
  return { source: `${source.slice(0, close)}\n${text}${source.slice(close)}`, text };
}

interface Edit {
  file: string;
  arrayName: string;
  entries: unknown[];
}

function allIds(c: ContentModule): Set<string> {
  return new Set([...c.LEADERS, ...c.POWERS, ...c.UNITS, ...c.BUILDINGS, ...c.DISASTERS].map((x) => x.id));
}

export async function scaffold(kind: ScaffoldKind, id: string, o: ScaffoldOptions): Promise<ScaffoldResult> {
  if (!SCAFFOLD_KINDS.includes(kind)) throw new ScaffoldError(`unknown kind "${kind}" (${SCAFFOLD_KINDS.join("|")})`);
  if (!ID.test(id)) throw new ScaffoldError(`id "${id}" must be snake_case ([a-z][a-z0-9_]*)`);
  if (o.faction !== undefined && !FACTIONS.includes(o.faction))
    throw new ScaffoldError(`unknown faction "${o.faction}" (${FACTIONS.join("|")})`);

  const before = await loadContentFrom(o.contentDir);
  const existing = allIds(before);
  const problemsBefore = new Set(before.validate(before.CONTENT));

  let edits: Edit[];
  const nextSteps: string[] = [];
  switch (kind) {
    case "unit": {
      const u = unitTemplate(id, o);
      edits = [{ file: "units.ts", arrayName: "UNITS", entries: [u] }];
      nextSteps.push(
        `Tune stats in packages/content/src/units.ts and compare: pnpm fl content table --only units`,
        `Try it in real matches once the sim supports it: pnpm fl sim --help (provided by @faultline/arena)`,
        `Add it to a producer's \`produces\` list (packages/content/src/buildings.ts: "${u.producedAt}")`,
        "Update roster counts in packages/content/test/content.test.ts if the unit is part of the shipped roster",
      );
      break;
    }
    case "building":
      edits = [{ file: "buildings.ts", arrayName: "BUILDINGS", entries: [buildingTemplate(id, o)] }];
      nextSteps.push(
        "Set slot/cost/role/produces in packages/content/src/buildings.ts",
        "Update the buildable-roster assertion in packages/content/test/content.test.ts",
      );
      break;
    case "disaster":
      edits = [{ file: "disasters.ts", arrayName: "DISASTERS", entries: [disasterTemplate(id, o)] }];
      nextSteps.push(
        "Design the effect timeline in packages/content/src/disasters.ts (light events must not change terrain)",
        "Add it to a map's disaster pool (biomes) and update the disaster count in content.test.ts",
      );
      break;
    case "power": {
      if (!o.leader) throw new ScaffoldError("`fl new power` needs --leader <leaderId>");
      const leader = before.LEADERS.find((l) => l.id === o.leader);
      if (!leader) throw new ScaffoldError(`unknown leader "${o.leader}"`);
      const slot = o.slot ?? 0;
      edits = [{ file: "leaders.ts", arrayName: "POWERS", entries: [powerTemplate(id, leader.id, slot, o.name)] }];
      nextSteps.push(
        `Design effects in packages/content/src/leaders.ts (closed effect set: terraform | setTerrain | damage | status | spawn — ADR-0012)`,
        slot === 3
          ? `Make it castable: set leader "${leader.id}".ultimate = "${id}"`
          : `Make it castable: put "${id}" in leader "${leader.id}".powers[${slot}] (replacing "${leader.powers[slot]}")`,
      );
      break;
    }
    case "leader": {
      const { leader, powers } = leaderTemplate(id, o);
      for (const p of powers) if (existing.has(p.id)) throw new ScaffoldError(`id "${p.id}" already exists`);
      edits = [{ file: "leaders.ts", arrayName: "LEADERS", entries: [leader] }];
      edits.push({ file: "leaders.ts", arrayName: "POWERS", entries: powers });
      nextSteps.push(
        "Fill in title/playstyle/passive/color and design the 3 powers + ultimate in packages/content/src/leaders.ts",
        "Roster rule: each faction ships exactly 3 leaders — validation will flag the faction until one is retired",
        "Add VO/VFX/SFX ids and an ADR or design note if the leader needs a new sim capability (ADR-0012 §2)",
      );
      break;
    }
  }
  const ids = edits.flatMap((e) => e.entries.map((x) => (x as { id: string }).id));
  for (const x of ids) if (existing.has(x)) throw new ScaffoldError(`id "${x}" already exists — refusing to duplicate`);

  // Apply edits in memory (several may target the same file).
  const sources = new Map<string, string>();
  const snippets: Record<string, string> = {};
  for (const e of edits) {
    const path = join(o.contentDir, e.file);
    const src = sources.get(path) ?? readFileSync(path, "utf8");
    const next = insertIntoArray(src, e.arrayName, e.entries);
    snippets[`${e.file} (${e.arrayName})`] = next.text;
    sources.set(path, next.source);
  }

  const files = [...sources.keys()];
  let newProblems: string[] = [];
  if (!o.dryRun) {
    const originals = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));
    for (const [path, src] of sources) writeFileSync(path, src);
    try {
      const after = await loadContentFrom(o.contentDir);
      const got = new Set(allIds(after));
      for (const x of ids) if (!got.has(x)) throw new ScaffoldError(`entry ${x} did not load after writing`);
      newProblems = after.validate(after.CONTENT).filter((p) => !problemsBefore.has(p));
    } catch (err) {
      for (const [f, src] of originals) writeFileSync(f, src);
      throw new ScaffoldError(`scaffold rolled back: content failed to load after edit (${(err as Error).message})`);
    }
  }
  nextSteps.push(
    "Search for `TODO(fl new)` and replace every placeholder",
    "Verify: pnpm vitest run --project @faultline/content && pnpm fl content diff HEAD",
    "Add a changeset: pnpm changeset (package @faultline/content, patch) — CONTENT_VERSION changes automatically",
  );
  return { kind, ids, files, snippets, newProblems, nextSteps };
}
