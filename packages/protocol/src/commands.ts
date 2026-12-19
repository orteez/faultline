/**
 * Player commands — the ONLY input to the deterministic simulation.
 *
 * Byte layout (little-endian; authoritative spec in ../WIRE.md):
 *
 *   header:  u8 kind | u8 player | u16 bodyLen
 *   move      (1): u8 flags | u8 n | u16 unit[n] | i32 x | i32 y      (Q16.16 metres)
 *   attack    (2): u8 flags | u8 n | u16 unit[n] | u16 target
 *   build     (3): u16 hub | u8 socket | u8 buildingType
 *   train     (4): u16 building | u8 unitType | u8 count
 *   terraform (5): u16 unit | u16 cx | u16 cy | u8 radius | i8 delta
 *   castPower (6): u8 slot | u8 reserved | u16 cx | u16 cy | u16 cx2 | u16 cy2
 *   stop          (7): u8 n | u16 unit[n]
 *   playerControl (8): u8 slot | u8 mode (0 = human, 1 = ai; relay-authored, player = 0xFF)
 */

export const CommandKind = {
  Move: 1,
  Attack: 2,
  Build: 3,
  Train: 4,
  Terraform: 5,
  CastPower: 6,
  Stop: 7,
  PlayerControl: 8,
} as const;
export type CommandKind = (typeof CommandKind)[keyof typeof CommandKind];

export const PlayerControlMode = {
  Human: 0,
  Ai: 1,
} as const;
export type PlayerControlMode = (typeof PlayerControlMode)[keyof typeof PlayerControlMode];

/** `player` byte for relay-authored system commands (e.g. playerControl). */
export const SYSTEM_PLAYER = 0xff;

/** `unit` value for a terraform not performed by a unit (debug / prototype). */
export const NO_UNIT = 0xffff;
export const FLAG_QUEUE = 1;
export const COMMAND_HEADER_BYTES = 4;
export const MAX_COMMAND_BODY_BYTES = 512;
export const MAX_UNITS_PER_COMMAND = 255;

interface Base {
  /** Player slot (0..254). Overwritten by the relay with the authenticated sender. */
  player: number;
}

export interface MoveCommand extends Base {
  kind: typeof CommandKind.Move;
  flags: number;
  units: number[];
  /** Q16.16 metres. */
  x: number;
  y: number;
}
export interface AttackCommand extends Base {
  kind: typeof CommandKind.Attack;
  flags: number;
  units: number[];
  target: number;
}
export interface BuildCommand extends Base {
  kind: typeof CommandKind.Build;
  hub: number;
  socket: number;
  buildingType: number;
}
export interface TrainCommand extends Base {
  kind: typeof CommandKind.Train;
  building: number;
  unitType: number;
  count: number;
}
export interface TerraformCommand extends Base {
  kind: typeof CommandKind.Terraform;
  unit: number;
  cx: number;
  cy: number;
  /** Chebyshev radius: 1 → 3x3. */
  radius: number;
  /** Signed level delta, -128..127 (typically ±1). */
  delta: number;
}
export interface CastPowerCommand extends Base {
  kind: typeof CommandKind.CastPower;
  /** 0..2 active powers, 3 ultimate. */
  slot: number;
  cx: number;
  cy: number;
  cx2: number;
  cy2: number;
}
export interface StopCommand extends Base {
  kind: typeof CommandKind.Stop;
  units: number[];
}
export interface PlayerControlCommand extends Base {
  kind: typeof CommandKind.PlayerControl;
  slot: number;
  mode: PlayerControlMode;
}

export type Command =
  | MoveCommand
  | AttackCommand
  | BuildCommand
  | TrainCommand
  | TerraformCommand
  | CastPowerCommand
  | StopCommand
  | PlayerControlCommand;

export class ProtocolError extends Error {
  override name = "ProtocolError";
}

function unitsBytes(units: readonly number[]): number {
  if (units.length < 1 || units.length > MAX_UNITS_PER_COMMAND) {
    throw new ProtocolError(`unit count ${units.length} out of range 1..${MAX_UNITS_PER_COMMAND}`);
  }
  return 2 * units.length;
}

/** Body size in bytes (excluding the 4-byte header). */
export function commandBodySize(cmd: Command): number {
  switch (cmd.kind) {
    case CommandKind.Move:
      return 10 + unitsBytes(cmd.units);
    case CommandKind.Attack:
      return 4 + unitsBytes(cmd.units);
    case CommandKind.Build:
    case CommandKind.Train:
      return 4;
    case CommandKind.Terraform:
      return 8;
    case CommandKind.CastPower:
      return 10;
    case CommandKind.Stop:
      return 1 + unitsBytes(cmd.units);
    case CommandKind.PlayerControl:
      return 2;
    default:
      throw new ProtocolError(`unknown command kind ${(cmd as { kind: number }).kind}`);
  }
}

/** Full encoded size including header. */
export function commandSize(cmd: Command): number {
  return COMMAND_HEADER_BYTES + commandBodySize(cmd);
}

function writeUnits(v: DataView, o: number, units: readonly number[]): number {
  v.setUint8(o, units.length);
  o += 1;
  for (const u of units) {
    v.setUint16(o, u, true);
    o += 2;
  }
  return o;
}

function readUnits(v: DataView, o: number): [number[], number] {
  const n = v.getUint8(o);
  if (n === 0) throw new ProtocolError("empty unit list");
  o += 1;
  const units = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    units[i] = v.getUint16(o, true);
    o += 2;
  }
  return [units, o];
}

/** Writes `cmd` at `offset`; returns the offset just past it. */
export function writeCommand(v: DataView, offset: number, cmd: Command): number {
  const body = commandBodySize(cmd);
  v.setUint8(offset, cmd.kind);
  v.setUint8(offset + 1, cmd.player);
  v.setUint16(offset + 2, body, true);
  let o = offset + COMMAND_HEADER_BYTES;
  switch (cmd.kind) {
    case CommandKind.Move:
      v.setUint8(o, cmd.flags);
      o = writeUnits(v, o + 1, cmd.units);
      v.setInt32(o, cmd.x, true);
      v.setInt32(o + 4, cmd.y, true);
      o += 8;
      break;
    case CommandKind.Attack:
      v.setUint8(o, cmd.flags);
      o = writeUnits(v, o + 1, cmd.units);
      v.setUint16(o, cmd.target, true);
      o += 2;
      break;
    case CommandKind.Build:
      v.setUint16(o, cmd.hub, true);
      v.setUint8(o + 2, cmd.socket);
      v.setUint8(o + 3, cmd.buildingType);
      o += 4;
      break;
    case CommandKind.Train:
      v.setUint16(o, cmd.building, true);
      v.setUint8(o + 2, cmd.unitType);
      v.setUint8(o + 3, cmd.count);
      o += 4;
      break;
    case CommandKind.Terraform:
      v.setUint16(o, cmd.unit, true);
      v.setUint16(o + 2, cmd.cx, true);
      v.setUint16(o + 4, cmd.cy, true);
      v.setUint8(o + 6, cmd.radius);
      v.setInt8(o + 7, cmd.delta);
      o += 8;
      break;
    case CommandKind.CastPower:
      v.setUint8(o, cmd.slot);
      v.setUint8(o + 1, 0);
      v.setUint16(o + 2, cmd.cx, true);
      v.setUint16(o + 4, cmd.cy, true);
      v.setUint16(o + 6, cmd.cx2, true);
      v.setUint16(o + 8, cmd.cy2, true);
      o += 10;
      break;
    case CommandKind.Stop:
      o = writeUnits(v, o, cmd.units);
      break;
    case CommandKind.PlayerControl:
      if (cmd.slot < 0 || cmd.slot > 0xff || !Number.isInteger(cmd.slot)) {
        throw new ProtocolError(`invalid playerControl slot ${cmd.slot}`);
      }
      if (cmd.mode !== PlayerControlMode.Human && cmd.mode !== PlayerControlMode.Ai) {
        throw new ProtocolError(`invalid playerControl mode ${cmd.mode}`);
      }
      v.setUint8(o, cmd.slot);
      v.setUint8(o + 1, cmd.mode);
      o += 2;
      break;
  }
  return o;
}

/** Reads one command at `offset`; returns it and the offset just past it. */
export function readCommand(v: DataView, offset: number): [Command, number] {
  if (offset + COMMAND_HEADER_BYTES > v.byteLength) throw new ProtocolError("truncated command header");
  const kind = v.getUint8(offset);
  const player = v.getUint8(offset + 1);
  const bodyLen = v.getUint16(offset + 2, true);
  const start = offset + COMMAND_HEADER_BYTES;
  const end = start + bodyLen;
  if (bodyLen > MAX_COMMAND_BODY_BYTES) throw new ProtocolError(`command body too large: ${bodyLen}`);
  if (end > v.byteLength) throw new ProtocolError("truncated command body");
  // Parse against a view bounded to this command so a lying bodyLen can never read
  // into the next command.
  const bv = new DataView(v.buffer, v.byteOffset + start, bodyLen);
  try {
    const [cmd, used] = readBody(bv, kind, player);
    if (used !== bodyLen) throw new ProtocolError(`command kind ${kind}: bodyLen ${bodyLen} does not match layout`);
    return [cmd, end];
  } catch (e) {
    if (e instanceof RangeError) throw new ProtocolError(`command kind ${kind}: body truncated`);
    throw e;
  }
}

function readBody(v: DataView, kind: number, player: number): [Command, number] {
  let o = 0;
  let cmd: Command;
  switch (kind) {
    case CommandKind.Move: {
      const flags = v.getUint8(o);
      const [units, o2] = readUnits(v, o + 1);
      cmd = { kind, player, flags, units, x: v.getInt32(o2, true), y: v.getInt32(o2 + 4, true) };
      o = o2 + 8;
      break;
    }
    case CommandKind.Attack: {
      const flags = v.getUint8(o);
      const [units, o2] = readUnits(v, o + 1);
      cmd = { kind, player, flags, units, target: v.getUint16(o2, true) };
      o = o2 + 2;
      break;
    }
    case CommandKind.Build:
      cmd = { kind, player, hub: v.getUint16(o, true), socket: v.getUint8(o + 2), buildingType: v.getUint8(o + 3) };
      o += 4;
      break;
    case CommandKind.Train:
      cmd = { kind, player, building: v.getUint16(o, true), unitType: v.getUint8(o + 2), count: v.getUint8(o + 3) };
      o += 4;
      break;
    case CommandKind.Terraform:
      cmd = {
        kind,
        player,
        unit: v.getUint16(o, true),
        cx: v.getUint16(o + 2, true),
        cy: v.getUint16(o + 4, true),
        radius: v.getUint8(o + 6),
        delta: v.getInt8(o + 7),
      };
      o += 8;
      break;
    case CommandKind.CastPower:
      cmd = {
        kind,
        player,
        slot: v.getUint8(o),
        cx: v.getUint16(o + 2, true),
        cy: v.getUint16(o + 4, true),
        cx2: v.getUint16(o + 6, true),
        cy2: v.getUint16(o + 8, true),
      };
      o += 10;
      break;
    case CommandKind.Stop: {
      const [units, o2] = readUnits(v, o);
      cmd = { kind, player, units };
      o = o2;
      break;
    }
    case CommandKind.PlayerControl: {
      const slot = v.getUint8(o);
      const mode = v.getUint8(o + 1);
      if (mode > PlayerControlMode.Ai) {
        throw new ProtocolError(`invalid playerControl mode ${mode}`);
      }
      cmd = { kind, player, slot, mode: mode as PlayerControlMode };
      o += 2;
      break;
    }
    default:
      throw new ProtocolError(`unknown command kind ${kind}`);
  }
  return [cmd, o];
}

/** Encodes a single command into a fresh buffer. */
export function encodeCommand(cmd: Command): Uint8Array {
  const out = new Uint8Array(commandSize(cmd));
  writeCommand(new DataView(out.buffer), 0, cmd);
  return out;
}

export function decodeCommand(bytes: Uint8Array): Command {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [cmd, end] = readCommand(v, 0);
  if (end !== bytes.byteLength) throw new ProtocolError("trailing bytes after command");
  return cmd;
}
