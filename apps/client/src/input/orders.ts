/**
 * Right-click smart orders (FL-030), resolved to protocol commands. Pure: no DOM, no sim access.
 *
 *  - right-click an enemy entity            → Attack (units that can't attack fall back to Move onto it)
 *  - right-click ground / own / allied unit → Move to the point
 *  - attack-move modifier + right-click     → Move with FLAG_ATTACK_MOVE (engage on the way)
 *
 * Unit lists are split into chunks of UNITS_PER_ORDER to fit the wire format.
 */
import { type Command, CommandKind, MAX_COMMAND_BODY_BYTES, MAX_UNITS_PER_COMMAND } from "@faultline/protocol";
import { FLAG_ATTACK_MOVE } from "@faultline/sim";

export const SmartOrder = { None: 0, Move: 1, AttackMove: 2, Attack: 3 } as const;
export type SmartOrder = (typeof SmartOrder)[keyof typeof SmartOrder];

export interface OrderTarget {
  /** Entity under the cursor (id), or -1 for ground. */
  entity: number;
  /** Owner of that entity (ignored for ground). */
  entityOwner: number;
  /** Ground point in world metres. */
  x: number;
  z: number;
}

/** Which order a right-click resolves to. `isEnemy(owner)` decides hostility (teams live in the sim). */
export function resolveSmartOrder(
  target: OrderTarget,
  attackMove: boolean,
  isEnemy: (owner: number) => boolean,
): SmartOrder {
  if (target.entity >= 0 && isEnemy(target.entityOwner)) return SmartOrder.Attack;
  return attackMove ? SmartOrder.AttackMove : SmartOrder.Move;
}

/** Metres → Q16.16, clamped to non-negative int32 (the sim clamps to the map). */
export function toQ16(m: number): number {
  if (!Number.isFinite(m) || m <= 0) return 0;
  return Math.min(0x7fffffff, Math.round(m * 65536));
}

/**
 * Units per command. MAX_UNITS_PER_COMMAND (255) alone is not enough: a 255-unit Move body is
 * 1 + 1 + 510 + 8 = 520 bytes > MAX_COMMAND_BODY_BYTES (512), which decoders reject. The largest
 * fixed part of any unit-list command is Move's (flags, count, x, y = 10 bytes).
 */
export const UNITS_PER_ORDER = Math.min(MAX_UNITS_PER_COMMAND, Math.floor((MAX_COMMAND_BODY_BYTES - 10) / 2));

function chunks(units: readonly number[]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < units.length; i += UNITS_PER_ORDER) out.push(units.slice(i, i + UNITS_PER_ORDER));
  return out;
}

/**
 * Builds the commands for `order` issued by `player` to `units` (already filtered to the player's
 * mobile units). `canAttack(id)` filters attackers for Attack orders; the rest are moved to the target.
 */
export function buildOrderCommands(
  order: SmartOrder,
  player: number,
  units: readonly number[],
  target: OrderTarget,
  canAttack: (id: number) => boolean = () => true,
): Command[] {
  if (units.length === 0 || order === SmartOrder.None) return [];
  const x = toQ16(target.x);
  const y = toQ16(target.z);
  const cmds: Command[] = [];
  if (order === SmartOrder.Attack) {
    const attackers = units.filter(canAttack);
    const others = units.filter((id) => !canAttack(id));
    for (const c of chunks(attackers))
      cmds.push({ kind: CommandKind.Attack, player, flags: 0, units: c, target: target.entity });
    for (const c of chunks(others)) cmds.push({ kind: CommandKind.Move, player, flags: 0, units: c, x, y });
    return cmds;
  }
  const flags = order === SmartOrder.AttackMove ? FLAG_ATTACK_MOVE : 0;
  for (const c of chunks(units)) cmds.push({ kind: CommandKind.Move, player, flags, units: c, x, y });
  return cmds;
}

export function buildStopCommands(player: number, units: readonly number[]): Command[] {
  return chunks(units).map((c) => ({ kind: CommandKind.Stop, player, units: c }));
}
