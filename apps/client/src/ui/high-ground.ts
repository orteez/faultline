/** Says in words what height is doing for the player right now: in fights, and under the cursor. */
import { RULES } from "@faultline/content";
import { NO_ENTITY, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField } from "@faultline/sim";
import { CELL_SIZE } from "../terrain-mesh.ts";

export interface HeightGrid {
  width: number;
  height: number;
  heights: Uint8Array;
}

export interface FightHeights {
  /** Own shooters standing higher than their target. */
  above: number;
  /** Own shooters standing lower than their target. */
  below: number;
}

export interface HeightReadout {
  text: string;
  level: "good" | "danger" | "info";
}

function cellHeight(grid: HeightGrid, wx: number, wz: number): number {
  const cx = Math.min(grid.width - 1, Math.max(0, Math.floor(wx / CELL_SIZE)));
  const cz = Math.min(grid.height - 1, Math.max(0, Math.floor(wz / CELL_SIZE)));
  return grid.heights[cz * grid.width + cx] as number;
}

/** Heights of each entity's cell, by id. */
function entityHeights(snapshot: Int32Array, grid: HeightGrid): Map<number, number> {
  const out = new Map<number, number>();
  for (let i = 0; i < (snapshot[1] ?? 0); i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    out.set(
      snapshot[o + SnapField.Id] as number,
      cellHeight(grid, (snapshot[o + SnapField.X] as number) / 65536, (snapshot[o + SnapField.Y] as number) / 65536),
    );
  }
  return out;
}

export function fightHeights(snapshot: Int32Array, grid: HeightGrid, localPlayer: number): FightHeights {
  const heights = entityHeights(snapshot, grid);
  const out: FightHeights = { above: 0, below: 0 };
  for (let i = 0; i < (snapshot[1] ?? 0); i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    if (snapshot[o + SnapField.Owner] !== localPlayer) continue;
    const target = snapshot[o + SnapField.TargetId] as number;
    if (target === NO_ENTITY) continue;
    const mine = heights.get(snapshot[o + SnapField.Id] as number) as number;
    const theirs = heights.get(target);
    if (theirs === undefined) continue;
    if (mine > theirs) out.above++;
    else if (mine < theirs) out.below++;
  }
  return out;
}

/** The average height of the selected entities, rounded, or null with nothing selected. */
export function selectionHeight(snapshot: Int32Array, grid: HeightGrid, ids: readonly number[]): number | null {
  if (ids.length === 0) return null;
  const heights = entityHeights(snapshot, grid);
  let sum = 0;
  let n = 0;
  for (const id of ids) {
    const h = heights.get(id);
    if (h === undefined) continue;
    sum += h;
    n++;
  }
  return n === 0 ? null : Math.round(sum / n);
}

/** A live fight comes first; otherwise how the ground under the cursor compares with the selection. */
export function heightReadout(
  fight: FightHeights,
  selected: number | null,
  cursor: number | null,
): HeightReadout | null {
  const range = RULES.terrain.highGroundRangeBonusPct;
  const reduction = RULES.terrain.highGroundDamageReductionPct;
  if (fight.above > 0 || fight.below > 0) {
    return fight.above >= fight.below
      ? {
          level: "good",
          text: `▲ High ground: ${fight.above} of yours ${fight.above === 1 ? "shoots" : "shoot"} with +${range}% range`,
        }
      : {
          level: "danger",
          text: `▼ Shooting uphill: ${fight.below} of yours ${fight.below === 1 ? "deals" : "deal"} ${reduction}% less damage`,
        };
  }
  if (selected === null || cursor === null || cursor === selected) return null;
  const diff = cursor - selected;
  return diff > 0
    ? { level: "good", text: `▲ Cursor is ${diff} higher: +${range}% range from up there` }
    : { level: "info", text: `▼ Cursor is ${-diff} lower: enemies down there deal ${reduction}% less up at you` };
}
