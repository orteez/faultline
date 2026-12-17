import { CommandKind, decodeCommand, encodeCommand } from "@faultline/protocol";
import { FLAG_ATTACK_MOVE } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import {
  buildOrderCommands,
  buildStopCommands,
  type OrderTarget,
  resolveSmartOrder,
  SmartOrder,
  toQ16,
  UNITS_PER_ORDER,
} from "../src/input/orders.ts";

const ground: OrderTarget = { entity: -1, entityOwner: -1, x: 10.5, z: 20 };
const enemy: OrderTarget = { entity: 42, entityOwner: 1, x: 30, z: 40 };
const friend: OrderTarget = { entity: 7, entityOwner: 0, x: 3, z: 4 };
const isEnemy = (o: number) => o !== 0;

describe("resolveSmartOrder", () => {
  it("ground → move, enemy → attack, ally → move, modifier → attack-move", () => {
    expect(resolveSmartOrder(ground, false, isEnemy)).toBe(SmartOrder.Move);
    expect(resolveSmartOrder(ground, true, isEnemy)).toBe(SmartOrder.AttackMove);
    expect(resolveSmartOrder(enemy, false, isEnemy)).toBe(SmartOrder.Attack);
    expect(resolveSmartOrder(enemy, true, isEnemy)).toBe(SmartOrder.Attack);
    expect(resolveSmartOrder(friend, false, isEnemy)).toBe(SmartOrder.Move);
    expect(resolveSmartOrder(friend, true, isEnemy)).toBe(SmartOrder.AttackMove);
  });
});

describe("buildOrderCommands", () => {
  it("move uses Q16.16 metres", () => {
    const [c] = buildOrderCommands(SmartOrder.Move, 0, [1, 2], ground);
    expect(c).toEqual({ kind: CommandKind.Move, player: 0, flags: 0, units: [1, 2], x: 10.5 * 65536, y: 20 * 65536 });
  });
  it("attack-move sets FLAG_ATTACK_MOVE", () => {
    const [c] = buildOrderCommands(SmartOrder.AttackMove, 1, [1], ground);
    expect(c.kind === CommandKind.Move && c.flags).toBe(FLAG_ATTACK_MOVE);
  });
  it("attack targets the entity; non-attackers move onto it", () => {
    const cmds = buildOrderCommands(SmartOrder.Attack, 0, [1, 2, 3], enemy, (id) => id !== 2);
    expect(cmds).toEqual([
      { kind: CommandKind.Attack, player: 0, flags: 0, units: [1, 3], target: 42 },
      { kind: CommandKind.Move, player: 0, flags: 0, units: [2], x: 30 * 65536, y: 40 * 65536 },
    ]);
  });
  it("splits large selections to fit the wire format and encodes", () => {
    const units = Array.from({ length: 600 }, (_, i) => i);
    const cmds = buildOrderCommands(SmartOrder.Move, 0, units, ground);
    expect(cmds).toHaveLength(Math.ceil(600 / UNITS_PER_ORDER));
    expect(cmds.flatMap((c) => (c.kind === CommandKind.Move ? c.units : []))).toEqual(units);
    for (const c of cmds) expect(decodeCommand(encodeCommand(c))).toEqual(c);
    const stops = buildStopCommands(0, units);
    expect(stops).toHaveLength(3);
    for (const c of stops) expect(decodeCommand(encodeCommand(c))).toEqual(c);
    const attacks = buildOrderCommands(SmartOrder.Attack, 0, units, enemy);
    for (const c of attacks) expect(decodeCommand(encodeCommand(c))).toEqual(c);
  });
  it("nothing selected → no commands", () => {
    expect(buildOrderCommands(SmartOrder.Move, 0, [], ground)).toEqual([]);
    expect(buildOrderCommands(SmartOrder.None, 0, [1], ground)).toEqual([]);
  });
  it("toQ16 clamps", () => {
    expect(toQ16(-3)).toBe(0);
    expect(toQ16(Number.NaN)).toBe(0);
    expect(toQ16(1)).toBe(65536);
  });
});
