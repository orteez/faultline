/**
 * Content overrides: deep-partial patches applied to a fresh copy of the content bundle,
 * so a balance experiment never touches the global CONTENT.
 *
 * Patch shape mirrors the bundle, except that id-keyed tables (units, buildings, leaders,
 * powers, disasters) are addressed by id instead of array index:
 *
 *   { units: { vg_hammer_tank: { hp: 300 } }, rules: { startingSupply: 600 } }
 *
 * An id key may also be a unique suffix after "_" ("hammer_tank" → "vg_hammer_tank");
 * ambiguous suffixes are an error. CLI form: `units.hammer_tank.hp=300`.
 *
 * Unknown keys are an error: the sim ignores fields it does not know, so a typo would otherwise
 * run the unpatched game and look like a balance change with no effect. Arrays are replaced whole,
 * and keys inside them are not checked.
 */
import {
  type BuildingDef,
  canonicalJson,
  type DisasterDef,
  fnv1aUtf8,
  type Leader,
  type Power,
  type UnitDef,
} from "@faultline/content";
import { type ContentRules, DEFAULT_TUNING, type GameContent } from "@faultline/sim";

export type ContentPatch = { [key: string]: unknown };

const ID_TABLES = new Set(["units", "buildings", "leaders", "powers", "disasters"]);

type OptionalKey<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];
/** Every optional field of T: the compiler rejects a list that misses one or names one that is gone. */
type OptionalFields<T> = Record<OptionalKey<T>, true>;

/** Optional fields may be absent from the base content, so they are listed here to stay patchable. */
const OPTIONAL_FIELDS = {
  units: {
    canTerraform: true,
    maxAlive: true,
    traits: true,
    shotSpeedMps: true,
    splashRadiusM: true,
  } satisfies OptionalFields<UnitDef>,
  buildings: {
    supplyPerSecond: true,
    powerTier: true,
    popCap: true,
    lpRatePct: true,
    maxPerPlayer: true,
    anchorRadiusM: true,
    produces: true,
    requiresResourceNode: true,
  } satisfies OptionalFields<BuildingDef>,
  leaders: {} satisfies OptionalFields<Leader>,
  powers: {} satisfies OptionalFields<Power>,
  disasters: {} satisfies OptionalFields<DisasterDef>,
  rules: { sim: true } satisfies OptionalFields<ContentRules>,
};

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Resolves an id key (exact or unique `_suffix`) within a table. */
export function resolveId(table: readonly { id: string }[], key: string, where: string): number {
  const exact = table.findIndex((x) => x.id === key);
  if (exact >= 0) return exact;
  const hits = table.map((x, i) => [x.id, i] as const).filter(([id]) => id.endsWith(`_${key}`));
  if (hits.length === 1) return hits[0][1];
  if (hits.length > 1) throw new Error(`override ${where}.${key} is ambiguous: ${hits.map(([id]) => id).join(", ")}`);
  throw new Error(`override ${where}.${key}: no such id (have ${table.map((x) => x.id).join(", ")})`);
}

function checkKey(key: string, known: readonly string[], here: string): void {
  if (!known.includes(key)) throw new Error(`override ${here}: no such field (have ${known.join(", ")})`);
}

/** `rules.sim` is absent from the base content, so its keys are checked against the sim's defaults. */
function checkSimTuning(sim: unknown, buildingIds: readonly string[]): void {
  if (!isObject(sim)) throw new Error("override rules.sim must be an object");
  for (const [k, v] of Object.entries(sim)) {
    checkKey(k, Object.keys(DEFAULT_TUNING), `rules.sim.${k}`);
    if (k !== "structureWeapons") continue;
    if (!isObject(v)) throw new Error("override rules.sim.structureWeapons must be an object");
    for (const [id, weapon] of Object.entries(v)) {
      const here = `rules.sim.structureWeapons.${id}`;
      checkKey(id, buildingIds, here);
      if (!isObject(weapon)) throw new Error(`override ${here} must be an object`);
      for (const f of Object.keys(weapon))
        checkKey(f, Object.keys(DEFAULT_TUNING.structureWeapons.hub), `${here}.${f}`);
    }
  }
}

/** `optional`: fields that may be set though `target` lacks them; null when the keys were checked already. */
function mergeInto(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
  path: string,
  optional: object | null = {},
): void {
  for (const [k, v] of Object.entries(patch)) {
    const here = path ? `${path}.${k}` : k;
    if (optional) checkKey(k, [...new Set([...Object.keys(target), ...Object.keys(optional)])], here);
    const cur = target[k];
    const fields: object | undefined = path === "" ? OPTIONAL_FIELDS[k as keyof typeof OPTIONAL_FIELDS] : undefined;
    if (Array.isArray(cur) && ID_TABLES.has(k) && path === "" && isObject(v)) {
      const table = cur as Record<string, unknown>[];
      for (const [id, sub] of Object.entries(v)) {
        const i = resolveId(table as unknown as { id: string }[], id, here);
        if (!isObject(sub)) throw new Error(`override ${here}.${id} must be an object`);
        mergeInto(table[i], sub, `${here}.${table[i].id as string}`, fields);
      }
    } else if (isObject(cur) && isObject(v)) {
      mergeInto(cur, v, here, optional === null || here === "rules.sim" ? null : fields);
    } else {
      if (cur !== undefined && isObject(cur) !== isObject(v))
        throw new Error(
          Array.isArray(cur)
            ? `override ${here} is a list: replace it whole, e.g. ${here}=[...]`
            : `override ${here} ${isObject(cur) ? "must be an object" : "has no fields to set"}`,
        );
      if (typeof v === "number" && !Number.isInteger(v))
        throw new Error(`override ${here}=${v}: content numbers must be integers (the sim is fixed-point)`);
      target[k] = structuredClone(v);
    }
  }
}

/** Returns a patched deep copy of `base`. `base` is never mutated. */
export function applyOverrides(base: GameContent, ...patches: (ContentPatch | undefined)[]): GameContent {
  const copy = structuredClone(base) as unknown as Record<string, unknown>;
  const buildingIds = base.buildings.map((b) => b.id);
  for (const p of patches) {
    if (!p) continue;
    if (isObject(p.rules) && "sim" in p.rules) checkSimTuning(p.rules.sim, buildingIds);
    mergeInto(copy, p, "");
  }
  return copy as unknown as GameContent;
}

/** CONTENT_VERSION of an arbitrary (possibly patched) bundle — same algorithm as @faultline/content. */
export function contentVersionOf(content: GameContent): number {
  return fnv1aUtf8(canonicalJson(content));
}

/** Parses a CLI value: integers, true/false, JSON arrays/objects, else a string. */
export function parseValue(raw: string): unknown {
  const s = raw.trim();
  if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (s === "true") return true;
  if (s === "false") return false;
  if (s.startsWith("[") || s.startsWith("{") || s.startsWith('"')) return JSON.parse(s);
  if (/^-?\d*\.\d+$/.test(s)) throw new Error(`"${raw}": content numbers must be integers`);
  return s;
}

/** `a.b.c=value` → { a: { b: { c: value } } }. */
export function parseOverride(expr: string): ContentPatch {
  const eq = expr.indexOf("=");
  if (eq <= 0) throw new Error(`override "${expr}" must look like path.to.key=value`);
  return pathPatch(expr.slice(0, eq).trim(), parseValue(expr.slice(eq + 1)));
}

export function pathPatch(path: string, value: unknown): ContentPatch {
  const keys = path.split(".").filter(Boolean);
  if (keys.length === 0) throw new Error(`empty override path`);
  let out: unknown = value;
  for (let i = keys.length - 1; i >= 0; i--) out = { [keys[i]]: out };
  return out as ContentPatch;
}

/** Deep-merges patches (later wins). */
export function mergePatches(...patches: (ContentPatch | undefined)[]): ContentPatch {
  const out: ContentPatch = {};
  const merge = (t: Record<string, unknown>, p: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(p)) {
      if (isObject(t[k]) && isObject(v)) merge(t[k] as Record<string, unknown>, v);
      else t[k] = isObject(v) ? merge({}, v) : v;
    }
    return t;
  };
  for (const p of patches) if (p) merge(out, p);
  return out;
}

/** `200..400:50` → [200, 250, ..., 400]; `a,b,c` → list; single value → [value]. */
export function parseRange(raw: string): unknown[] {
  const m = /^(-?\d+)\.\.(-?\d+)(?::(\d+))?$/.exec(raw.trim());
  if (m) {
    const a = Number.parseInt(m[1], 10);
    const b = Number.parseInt(m[2], 10);
    const step = m[3] ? Number.parseInt(m[3], 10) : 1;
    if (step <= 0) throw new Error(`range step must be > 0 in "${raw}"`);
    const out: number[] = [];
    if (a <= b) for (let v = a; v <= b; v += step) out.push(v);
    else for (let v = a; v >= b; v -= step) out.push(v);
    if (out.length > 1000) throw new Error(`range "${raw}" has more than 1000 values`);
    return out;
  }
  if (raw.includes(",")) return raw.split(",").map(parseValue);
  return [parseValue(raw)];
}

/** `key=200..400:50` → { key, values }. */
export function parseSweepParam(expr: string): { path: string; values: unknown[] } {
  const eq = expr.indexOf("=");
  if (eq <= 0) throw new Error(`sweep param "${expr}" must look like path.to.key=lo..hi:step`);
  return { path: expr.slice(0, eq).trim(), values: parseRange(expr.slice(eq + 1)) };
}
