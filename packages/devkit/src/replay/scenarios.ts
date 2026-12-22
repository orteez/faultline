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

/**
 * Both armies walk one corridor (rows 44/46, clear of bedrock) in opposite directions while a storm of
 * terrain edits rebuilds the cells under their feet: a sweeping brush that is undone 24 ticks later, a
 * full-width trench (2-level cliff) cut and refilled 40 ticks later, and Dozer jobs. Every edit is
 * paired with its inverse, so the corridor stays crossable and units really do walk end to end.
 * Unit ids 16..23 are the tick-320 Train orders' output (re-check them if the start layout changes).
 */
function rebuildStorm(): Script {
  const p0Trained = [16, 18, 20, 22];
  const p1Trained = [17, 19, 21, 23];
  const west = "hub0.x-8m"; // corridor ends, cells ~12 and ~100
  const east = "hub0.x+168m";
  const row0 = "hub0.y-40m"; // row 44 (player 0)
  const row1 = "hub0.y-36m"; // row 46 (player 1)
  const turns = new Map<number, Record<string, unknown>[]>();
  const add = (tick: number, c: Record<string, unknown>) => {
    const list = turns.get(tick);
    if (list) list.push(c);
    else turns.set(tick, [c]);
  };
  const move = (tick: number, player: number, units: string | number[], x: string, y: string) =>
    add(tick, { kind: "move", player, units, x, y });
  add(1, { kind: "build", player: 0, hub: 0, socket: 0, buildingType: 3 });
  add(1, { kind: "build", player: 1, hub: 7, socket: 0, buildingType: 3 });
  move(2, 0, "p0", west, row0);
  move(2, 1, "p1", east, row1);
  move(240, 0, "p0", east, row0);
  move(240, 1, "p1", west, row1);
  add(320, { kind: "train", player: 0, building: 14, unitType: 0, count: 5 });
  add(320, { kind: "train", player: 1, building: 15, unitType: 9, count: 5 });
  move(940, 0, p0Trained, west, row0);
  move(940, 1, p1Trained, east, row1);
  move(1000, 0, [1, 2, 3, 4, 5], west, row0);
  move(1000, 1, [8, 9, 10, 11, 12], east, row1);
  move(1180, 0, p0Trained, east, row0);
  move(1180, 1, p1Trained, west, row1);
  for (let i = 0; i < 205; i++) {
    const tick = 10 + i * 8;
    const brush = {
      kind: "terraform",
      unit: "none",
      cx: `hub0.x+${2 + ((i * 11) % 82)}`,
      cy: `hub0.y-${21 - (i % 5)}`, // rows 43..47
      radius: 1 + (i % 3),
    };
    const d = i % 2 === 0 ? 1 : -1;
    add(tick, { ...brush, player: i % 2, delta: d });
    add(tick + 24, { ...brush, player: 1 - (i % 2), delta: -d });
    if (i % 8 === 0) {
      const trench = {
        kind: "terraform",
        player: (i >> 3) % 2,
        unit: "none",
        cx: `hub0.x+${6 + ((i * 13) % 76)}`,
        cy: "hub0.y-19",
        radius: 3,
      };
      add(tick + 4, { ...trench, delta: -2 });
      add(tick + 44, { ...trench, delta: 2 });
    }
  }
  for (let k = 0, tick = 40; tick < 1700; k++, tick += 300) {
    add(tick, {
      kind: "terraform",
      player: 0,
      unit: "p0.dozer",
      cx: `hub0.x+${4 + k * 6}`,
      cy: "hub0.y-20",
      radius: 1,
      delta: k % 2 ? 1 : -1,
    });
    add(tick, {
      kind: "terraform",
      player: 1,
      unit: "p1.dozer",
      cx: `hub0.x+${80 - k * 6}`,
      cy: "hub0.y-18",
      radius: 1,
      delta: k % 2 ? -1 : 1,
    });
  }
  return {
    name: "rebuild-storm",
    description:
      "Both armies walk one corridor in opposite directions while hundreds of terrain edits (sweeping raise/undo brushes, trenches cut and refilled, Dozer jobs) rebuild the cells under their path; stresses region rebuilds now and flow-field invalidation later.",
    seed: 6006,
    ticks: 1800,
    mode: "1v1",
    config: { width: 128, height: 128, players: 2, startingSupply: 1500, chargeTerraform: false },
    commands: [...turns.keys()].sort((a, b) => a - b).map((tick) => turn(tick, ...(turns.get(tick) ?? []))),
  };
}

/**
 * Fog of war on (ADR-0033). Player 1 is run by the in-sim takeover AI while player 0 probes its
 * base: Attack commands on the enemy hub (id 7) before and after it is seen, unitless terraform on
 * hidden and visible cells, a march there and back so targets are gained and lost, and Dozer jobs.
 */
function fogOfWar(): Script {
  const attack = (tick: number) => turn(tick, { kind: "attack", player: 0, units: "p0", target: 7 });
  const march = (tick: number, x: string, y: string) =>
    turn(tick, { kind: "move", player: 0, flags: 2, units: "p0", x, y });
  const edit = (cx: string, cy: string, delta: number) => ({
    kind: "terraform",
    player: 0,
    unit: "none",
    cx,
    cy,
    radius: 1,
    delta,
  });
  return {
    name: "fog-of-war",
    description:
      "Fog on: hidden Attack and unitless-terraform rejections, targets gained and lost, takeover AI under fog.",
    seed: 7007,
    ticks: 2400,
    mode: "1v1",
    config: { width: 128, height: 128, players: 2, startingSupply: 1500, fog: true },
    commands: [
      turn(1, { kind: "playercontrol", mode: "ai", slot: 1 }, { kind: "build", hub: 0, socket: 0, buildingType: 3 }),
      attack(2),
      turn(3, edit("hub1.x-12", "hub1.y+10", 1), edit("hub0.x+10", "hub0.y-8", 1)),
      march(5, "hub1.x-30m", "hub1.y+0m"),
      turn(200, { kind: "terraform", player: 0, unit: "p0.dozer", cx: "hub0.x+14", cy: "hub0.y+8", delta: 1 }),
      march(420, "hub1.x+0m", "hub1.y+0m"),
      attack(520),
      attack(640),
      turn(700, edit("hub1.x-12", "hub1.y+10", -1)),
      march(760, "hub0.x+20m", "hub0.y+0m"),
      march(1100, "hub1.x+0m", "hub1.y+0m"),
      attack(1400),
      march(1700, "hub0.x+20m", "hub0.y+0m"),
    ],
  };
}

export const SCENARIOS: Record<string, () => Script> = {
  "fog-of-war": fogOfWar,
  "terraform-spam": terraformSpam,
  "mass-move": massMove,
  "ffa-4p": ffa4,
  "rebuild-storm": rebuildStorm,
};
