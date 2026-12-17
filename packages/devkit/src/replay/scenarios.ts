/**
 * Built-in scenario scripts used to (re)create the golden replay corpus and benches.
 * They use only script sugar, so they keep working when map generation changes.
 */
import type { Script } from "./script.ts";

const turn = (tick: number, ...commands: Record<string, unknown>[]) => ({ tick, commands: commands as never[] });

function terraformSpam(): Script {
  const commands = [turn(2, { kind: "move", player: 0, units: "p0", x: "hub0.x+30m", y: "hub0.y+0m" })];
  for (let i = 0; i < 60; i++) {
    commands.push(
      turn(
        5 + i * 5,
        {
          kind: "terraform",
          player: 0,
          unit: "none",
          cx: `hub0.x+${10 + (i % 20)}`,
          cy: `hub0.y${i % 2 ? "+" : "-"}${6 + (i % 7)}`,
          radius: 1 + (i % 3),
          delta: i % 4 === 3 ? -1 : 1,
        },
        {
          kind: "terraform",
          player: 1,
          unit: "p1.dozer",
          cx: `hub1.x-${10 + (i % 20)}`,
          cy: `hub1.y+${i % 9}`,
          radius: 1,
          delta: -1,
        },
        // Deliberately illegal: inside the enemy anchor zone → must be rejected identically everywhere.
        { kind: "terraform", player: 0, unit: "none", cx: "hub1.x+0", cy: "hub1.y+2", radius: 1, delta: 1 },
      ),
    );
  }
  return {
    name: "terraform-spam",
    description: "Both players spam raise/lower edits (incl. anchor-zone rejections) while units move.",
    seed: 1001,
    ticks: 400,
    mode: "1v1",
    config: { width: 128, height: 128, players: 2 },
    commands,
  };
}

function massMove(): Script {
  const commands = [];
  for (let i = 0; i < 12; i++) {
    const p = i % 2;
    const q = 1 - p;
    commands.push(
      turn(1 + i * 40, {
        kind: "move",
        player: p,
        units: `p${p}`,
        x: `hub${q}.x${i % 3 ? "+" : "-"}${8 + i}m`,
        y: `hub${q}.y+${i}m`,
      }),
    );
    commands.push(turn(21 + i * 40, { kind: "stop", player: q, units: `p${q}[0:3]` }));
  }
  return {
    name: "mass-move",
    description: "All units cross the map repeatedly with stop orders interleaved (movement + arrival).",
    seed: 2002,
    ticks: 500,
    mode: "1v1",
    config: { width: 128, height: 128, players: 2 },
    commands,
  };
}

function ffa4(): Script {
  const commands = [];
  for (let i = 0; i < 40; i++) {
    const p = i % 4;
    const q = (p + 1) % 4;
    commands.push(
      turn(
        3 + i * 9,
        { kind: "move", player: p, units: `p${p}[0:${2 + (i % 4)}]`, x: `hub${q}.x+0m`, y: `hub${q}.y+0m` },
        {
          kind: "terraform",
          player: p,
          unit: "none",
          cx: `hub${p}.x+${12 + (i % 5)}`,
          cy: `hub${p}.y+${12 - (i % 9)}`,
          radius: 2,
          delta: i % 2 ? 1 : -1,
        },
      ),
    );
  }
  return {
    name: "ffa-4p",
    description: "Four players on a 192×192 map: moves toward neighbours plus terraform edits (multi-player ordering).",
    seed: 3003,
    ticks: 600,
    mode: "ffa4",
    config: { width: 192, height: 192, players: 4 },
    commands,
  };
}

export const SCENARIOS: Record<string, () => Script> = {
  "terraform-spam": terraformSpam,
  "mass-move": massMove,
  "ffa-4p": ffa4,
};
