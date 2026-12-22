/**
 * MatchDescriptor v1 (ADR-0026): the only input to `new Sim(...)` for online play, spectating and replays.
 * Canonical encoding, validation and hash. Mirrored in server/internal/protocol/descriptor.go.
 */
import { ProtocolError } from "./commands.ts";

export const MATCH_MODES = ["1v1", "2v2", "3v3", "coop"] as const;
export type MatchMode = (typeof MATCH_MODES)[number];
export const DESCRIPTOR_DISASTERS = ["off", "light", "chaos"] as const;
export const SLOT_CONTROLLERS = ["human", "bot"] as const;

export const MAX_SLOTS = 8;
export const MAX_STARTING_SUPPLY = 1_000_000;
/** Every descriptor string. The charset needs no JSON escaping, so TS and Go encode identical bytes. */
export const DESCRIPTOR_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

const SLOTS_PER_MODE: Partial<Record<MatchMode, number>> = { "1v1": 2, "2v2": 4, "3v3": 6 };

export interface MatchSlot {
  slot: number;
  team: number;
  leader: string;
  controller: (typeof SLOT_CONTROLLERS)[number];
  /** Present if and only if `controller` is "bot". */
  bot?: string;
}

export interface MatchDescriptor {
  v: 1;
  matchId: string;
  versions: { sim: number; protocol: number; content: number };
  /** u32, chosen by the api. */
  seed: number;
  mode: MatchMode;
  /** `hash` is FNV-1a 32 of the FMAP bytes. */
  map: { id: string; hash: number };
  slots: MatchSlot[];
  rules: {
    disasters: (typeof DESCRIPTOR_DISASTERS)[number];
    startingSupply: number;
    allowUnitlessTerraform: boolean;
    /** Team fog of war (ADR-0033). */
    fog: boolean;
  };
}

function fail(what: string): never {
  throw new ProtocolError(`descriptor: ${what}`);
}

function object(v: unknown, path: string, keys: readonly string[], optional: readonly string[] = []) {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(`${path} must be an object`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!keys.includes(k) && !optional.includes(k)) fail(`${path} has unknown key ${k}`);
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(`${path}.${k} is missing`);
  return o;
}

function int(v: unknown, path: string, max = 0xffffffff): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > max) fail(`${path} must be an integer 0..${max}`);
  return v + 0; // normalizes -0
}

function id(v: unknown, path: string): string {
  if (typeof v !== "string" || !DESCRIPTOR_ID_PATTERN.test(v)) fail(`${path} must match ${DESCRIPTOR_ID_PATTERN}`);
  return v;
}

function oneOf<T extends string>(v: unknown, path: string, values: readonly T[]): T {
  if (!values.includes(v as T)) fail(`${path} must be one of ${values.join("|")}`);
  return v as T;
}

/** Strictly validates an untrusted value and returns a fresh descriptor. Unknown keys are rejected. */
export function validateDescriptor(value: unknown): MatchDescriptor {
  const d = object(value, "$", ["v", "matchId", "versions", "seed", "mode", "map", "slots", "rules"]);
  if (d.v !== 1) fail("v must be 1");
  const versions = object(d.versions, "versions", ["sim", "protocol", "content"]);
  const map = object(d.map, "map", ["id", "hash"]);
  const rules = object(d.rules, "rules", ["disasters", "startingSupply", "allowUnitlessTerraform", "fog"]);
  const mode = oneOf(d.mode, "mode", MATCH_MODES);
  if (!Array.isArray(d.slots) || d.slots.length < 1 || d.slots.length > MAX_SLOTS)
    fail(`slots must have 1..${MAX_SLOTS}`);
  const slots = d.slots.map((raw, i): MatchSlot => {
    const s = object(raw, `slots[${i}]`, ["slot", "team", "leader", "controller"], ["bot"]);
    if (int(s.slot, `slots[${i}].slot`) !== i) fail(`slots[${i}].slot must be ${i}`);
    const out: MatchSlot = {
      slot: i,
      team: int(s.team, `slots[${i}].team`, MAX_SLOTS - 1),
      leader: id(s.leader, `slots[${i}].leader`),
      controller: oneOf(s.controller, `slots[${i}].controller`, SLOT_CONTROLLERS),
    };
    if (Object.hasOwn(s, "bot") !== (out.controller === "bot")) fail(`slots[${i}].bot is for bot slots only`);
    if (out.controller === "bot") out.bot = id(s.bot, `slots[${i}].bot`);
    return out;
  });
  const size = SLOTS_PER_MODE[mode];
  if (size !== undefined) {
    const team0 = slots.filter((s) => s.team === 0).length;
    const team1 = slots.filter((s) => s.team === 1).length;
    if (slots.length !== size || team0 !== size / 2 || team1 !== size / 2) {
      fail(`${mode} needs ${size} slots split evenly between teams 0 and 1`);
    }
  }
  if (typeof rules.allowUnitlessTerraform !== "boolean") fail("rules.allowUnitlessTerraform must be a boolean");
  if (typeof rules.fog !== "boolean") fail("rules.fog must be a boolean");
  return {
    v: 1,
    matchId: id(d.matchId, "matchId"),
    versions: {
      sim: int(versions.sim, "versions.sim"),
      protocol: int(versions.protocol, "versions.protocol"),
      content: int(versions.content, "versions.content"),
    },
    seed: int(d.seed, "seed"),
    mode,
    map: { id: id(map.id, "map.id"), hash: int(map.hash, "map.hash") },
    slots,
    rules: {
      disasters: oneOf(rules.disasters, "rules.disasters", DESCRIPTOR_DISASTERS),
      startingSupply: int(rules.startingSupply, "rules.startingSupply", MAX_STARTING_SUPPLY),
      allowUnitlessTerraform: rules.allowUnitlessTerraform,
      fog: rules.fog,
    },
  };
}

export function parseDescriptor(text: string): MatchDescriptor {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail("not valid JSON");
  }
  return validateDescriptor(raw);
}

function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    const fields = Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`);
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Canonical UTF-8 bytes: sorted keys, no whitespace, integers only. Always ASCII. */
export function encodeDescriptor(descriptor: MatchDescriptor): Uint8Array {
  const text = canonicalJson(validateDescriptor(descriptor));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

/** FNV-1a 32 of the canonical encoding. */
export function descriptorHash(descriptor: MatchDescriptor): number {
  let h = 0x811c9dc5;
  for (const b of encodeDescriptor(descriptor)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h;
}
