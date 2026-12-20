/**
 * Command scripts for `fl replay record --script <file.json>`.
 *
 * A script is either an array of turns or `{ seed?, ticks?, mode?, config?, commands: Turn[] }`.
 * Commands use the protocol's JSON shape (`kind` may be a number or a name like "move"), plus
 * authoring sugar resolved against the freshly created world at record time:
 *   units: "p0" (all of player 0's non-hub units) | "p0[0:4]" (slice) | number[]
 *   unit:  "p0.dozer" | "none" | number
 *   cx/cy: integer cell | "hub1.x+12" | "hub0.y-10"
 *   x/y:   Q16.16 int | "128m" (metres) | "hub1.x+4m" (hub cell centre + metres)
 * The recorded replay always stores the resolved integers, so it is independent of this sugar.
 */
import { fromInt } from "@faultline/fixed";
import { type Command, CommandKind, NO_UNIT, PlayerControlMode, SYSTEM_PLAYER } from "@faultline/protocol";
import { EntityType, hubCell, type Sim } from "@faultline/sim";
import { type ReplayConfig, ReplayFormatError, type Turn } from "./format.ts";

export interface Script {
  seed?: number;
  ticks?: number;
  mode?: string;
  name?: string;
  description?: string;
  config?: Partial<ReplayConfig>;
  commands: Turn[];
}

const KIND_BY_NAME: Record<string, number> = {
  move: CommandKind.Move,
  attack: CommandKind.Attack,
  build: CommandKind.Build,
  train: CommandKind.Train,
  terraform: CommandKind.Terraform,
  castpower: CommandKind.CastPower,
  stop: CommandKind.Stop,
  playercontrol: CommandKind.PlayerControl,
};

export function parseScript(raw: unknown): Script {
  if (Array.isArray(raw)) return { commands: raw as Turn[] };
  if (raw && typeof raw === "object" && Array.isArray((raw as Script).commands)) return raw as Script;
  throw new ReplayFormatError("script must be an array of turns or an object with a `commands` array");
}

export function unitsOf(sim: Sim, player: number, type?: number): number[] {
  const e = sim.world.entities;
  const out: number[] = [];
  for (let id = 0; id < e.highWater; id++) {
    if (!e.alive[id] || e.owner[id] !== player || e.type[id] === EntityType.Hub) continue;
    if (type === undefined || e.type[id] === type) out.push(id);
  }
  return out;
}

function resolveUnits(sim: Sim, v: unknown): number[] {
  if (Array.isArray(v)) return v.map((x) => Number(x) | 0);
  const m = typeof v === "string" ? /^p(\d)(?:\[(\d*):(\d*)\])?$/.exec(v) : null;
  if (!m) throw new ReplayFormatError(`bad units selector ${JSON.stringify(v)} (use "p0", "p0[0:4]" or an id array)`);
  const all = unitsOf(sim, Number(m[1]));
  return m[2] !== undefined ? all.slice(m[2] ? Number(m[2]) : 0, m[3] ? Number(m[3]) : all.length) : all;
}

function resolveUnit(sim: Sim, v: unknown): number {
  if (typeof v === "number") return v;
  if (v === "none" || v === undefined) return NO_UNIT;
  const m = typeof v === "string" ? /^p(\d)\.dozer(?:\[(\d+)\])?$/.exec(v) : null;
  if (!m) throw new ReplayFormatError(`bad unit selector ${JSON.stringify(v)} (use "p0.dozer", "none" or an id)`);
  const id = unitsOf(sim, Number(m[1]), EntityType.Dozer)[Number(m[2] ?? 0)];
  if (id === undefined) throw new ReplayFormatError(`no dozer for ${v}`);
  return id;
}

const HUB_EXPR = /^hub(\d)\.(x|y)([+-]\d+)?(m?)$/;

/** Cell coordinate. */
function resolveCell(sim: Sim, v: unknown): number {
  if (typeof v === "number") return v | 0;
  const m = typeof v === "string" ? HUB_EXPR.exec(v) : null;
  if (!m || m[4]) throw new ReplayFormatError(`bad cell value ${JSON.stringify(v)} (int or "hub0.x+12")`);
  const [hx, hy] = hubCell(sim.world, Number(m[1]));
  return (m[2] === "x" ? hx : hy) + Number(m[3] ?? 0);
}

/** Q16.16 metres. */
function resolveMetres(sim: Sim, v: unknown): number {
  if (typeof v === "number") return v | 0;
  if (typeof v === "string") {
    const plain = /^(-?\d+)m$/.exec(v);
    if (plain) return fromInt(Number(plain[1]));
    const m = HUB_EXPR.exec(v);
    if (m) {
      const [hx, hy] = hubCell(sim.world, Number(m[1]));
      const cell = m[2] === "x" ? hx : hy;
      return fromInt(cell * 2 + 1 + Number(m[3] ?? 0));
    }
  }
  throw new ReplayFormatError(`bad metres value ${JSON.stringify(v)} (Q16.16 int, "128m" or "hub1.x+4m")`);
}

export function resolveCommand(sim: Sim, raw: Record<string, unknown>): Command {
  const kind = typeof raw.kind === "string" ? KIND_BY_NAME[raw.kind.toLowerCase()] : Number(raw.kind);
  if (!kind) throw new ReplayFormatError(`unknown command kind ${JSON.stringify(raw.kind)}`);
  const player = Number(raw.player ?? 0) | 0;
  switch (kind) {
    case CommandKind.Move:
      return {
        kind,
        player,
        flags: Number(raw.flags ?? 0),
        units: resolveUnits(sim, raw.units),
        x: resolveMetres(sim, raw.x),
        y: resolveMetres(sim, raw.y),
      };
    case CommandKind.Attack:
      return {
        kind,
        player,
        flags: Number(raw.flags ?? 0),
        units: resolveUnits(sim, raw.units),
        target: Number(raw.target),
      };
    case CommandKind.Stop:
      return { kind, player, units: resolveUnits(sim, raw.units) };
    case CommandKind.Terraform:
      return {
        kind,
        player,
        unit: resolveUnit(sim, raw.unit),
        cx: resolveCell(sim, raw.cx),
        cy: resolveCell(sim, raw.cy),
        radius: Number(raw.radius ?? 1),
        delta: Number(raw.delta ?? 1),
      };
    case CommandKind.Build:
      return { kind, player, hub: Number(raw.hub), socket: Number(raw.socket), buildingType: Number(raw.buildingType) };
    case CommandKind.Train:
      return { kind, player, building: Number(raw.building), unitType: Number(raw.unitType), count: Number(raw.count) };
    case CommandKind.CastPower:
      return {
        kind,
        player,
        slot: Number(raw.slot),
        cx: resolveCell(sim, raw.cx),
        cy: resolveCell(sim, raw.cy),
        cx2: resolveCell(sim, raw.cx2 ?? raw.cx),
        cy2: resolveCell(sim, raw.cy2 ?? raw.cy),
      };
    case CommandKind.PlayerControl: {
      const slot = Number(raw.slot);
      if (!Number.isInteger(slot) || slot < 0 || slot > 255) {
        throw new ReplayFormatError(`bad playerControl slot ${JSON.stringify(raw.slot)}`);
      }
      const m = raw.mode;
      let mode: PlayerControlMode;
      if (m === "human" || m === PlayerControlMode.Human) mode = PlayerControlMode.Human;
      else if (m === "ai" || m === PlayerControlMode.Ai) mode = PlayerControlMode.Ai;
      else throw new ReplayFormatError(`bad playerControl mode ${JSON.stringify(m)} (use "human", "ai", 0 or 1)`);
      return { kind, player: SYSTEM_PLAYER, slot, mode };
    }
    default:
      throw new ReplayFormatError(`unknown command kind ${kind}`);
  }
}

/** Resolves sugar in every command against `sim` (which must be freshly created). Sorts turns by tick. */
export function resolveTurns(sim: Sim, turns: readonly Turn[]): Turn[] {
  return [...turns]
    .sort((a, b) => a.tick - b.tick)
    .map((t) => ({
      tick: t.tick,
      commands: t.commands.map((c) => resolveCommand(sim, c as unknown as Record<string, unknown>)),
    }));
}
