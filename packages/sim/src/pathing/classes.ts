/**
 * Movement classes (ADR-0009): each ground class has its own portal graph and flow fields.
 * Aircraft skip pathing entirely (straight-line steering).
 */
import { ArmorClass } from "../game-content.ts";
import { TerrainType } from "../terrain.ts";

export const MoveClass = { Infantry: 0, Vehicle: 1 } as const;
export type MoveClass = (typeof MoveClass)[keyof typeof MoveClass];
export const MOVE_CLASS_COUNT = 2;

/** Movement class of a unit by its armor class (vehicle armor → Vehicle, everything else → Infantry). */
export function moveClassOfArmor(armor: number): MoveClass {
  return armor === ArmorClass.Vehicle ? MoveClass.Vehicle : MoveClass.Infantry;
}

/** Half-step cost of a plain cell; an orthogonal step between two plain cells costs 10. */
export const BASE_CELL_COST = 5;

/**
 * Per-terrain half-step costs for one class, derived from the movement slows so that path cost
 * tracks travel time: cost = BASE × 100 / (100 − slow%), integer, clamped to 1..255.
 */
export function cellCostTable(waterSlowPct: number, mudSlowPct: number): Uint8Array {
  const t = new Uint8Array(256).fill(BASE_CELL_COST);
  const slowed = (pct: number) => {
    const keep = 100 - pct;
    if (keep <= 0) return 255;
    return Math.max(1, Math.min(255, Math.trunc((BASE_CELL_COST * 100 * 2 + keep) / (2 * keep))));
  };
  t[TerrainType.Water] = slowed(waterSlowPct);
  t[TerrainType.Mud] = slowed(mudSlowPct);
  return t;
}
