/**
 * Transactional terrain edits: validate → apply → connectivity check → commit or roll back.
 * Nothing observable changes when a transaction is rejected.
 */
import { CHUNK_SHIFT, MAX_TERRAFORM_CELLS, NEUTRAL_PLAYER, TERRAFORM_BASE_COST } from "./constants.ts";
import { clampHeight } from "./heightfield.ts";
import { CellFlag, TerrainType } from "./terrain.ts";
import type { World } from "./world.ts";

export type TerraformReason =
  | "ok"
  | "empty"
  | "out_of_bounds"
  | "too_many_cells"
  | "bedrock"
  | "footprint"
  | "anchor_zone"
  | "no_change"
  | "insufficient_supply"
  | "walls_in_hub";

export interface TerraformResult {
  ok: boolean;
  reason: TerraformReason;
  /** Supply charged (whole units). 0 when rejected or not charged. */
  cost: number;
  /** Number of cells whose height actually changed. */
  changed: number;
  /** First offending cell for rejections tied to a cell, else -1. */
  cell: number;
}

export interface TerraformOptions {
  /** Acting player (0..7) or NEUTRAL_PLAYER for disasters/scripts. Default NEUTRAL_PLAYER. */
  player?: number;
  /** Deduct supply from `player`. Default false. */
  charge?: boolean;
  /** Skip the anti-wall-in check (map scripts only). Default false. */
  skipConnectivity?: boolean;
  /** Supply per 9 cells at 1x (content rules.terrain.dozerActionCostSupply). Default TERRAFORM_BASE_COST. */
  baseCost?: number;
}

const reject = (reason: TerraformReason, cell = -1): TerraformResult => ({
  ok: false,
  reason,
  cost: 0,
  changed: 0,
  cell,
});

/**
 * Cost multiplier in halves for moving a cell from `oldH` to `newH` relative to the
 * map-authored `baseH`: moving away from base costs 1x, 1.5x, 2x... for the 1st, 2nd,
 * 3rd... level away (GDD); moving back toward base always costs 1x.
 */
export function levelCostHalves(baseH: number, oldH: number, newH: number): number {
  const before = Math.abs(oldH - baseH);
  const after = Math.abs(newH - baseH);
  if (after <= before) return 2;
  return after + 1; // after=1 → 2 (1x), 2 → 3 (1.5x), 3 → 4 (2x)
}

/** Supply cost: TERRAFORM_BASE_COST per 9 cells at 1x, rounded up. */
export function terraformCost(sumHalves: number, base: number = TERRAFORM_BASE_COST): number {
  const num = base * sumHalves;
  return Math.trunc((num + 17) / 18);
}

/**
 * Applies `delta` levels to every cell in `cells` as ONE transaction.
 *
 * Rejected (and fully rolled back) if any cell is out of bounds, bedrock, under a
 * building footprint, inside an enemy anchor zone, if the player cannot pay, or if
 * afterwards some hub can no longer reach an enemy hub (anti-wall-in).
 */
export function applyTerraform(
  world: World,
  cells: readonly number[],
  delta: number,
  opts: TerraformOptions = {},
): TerraformResult {
  const player = opts.player ?? NEUTRAL_PLAYER;
  if (cells.length === 0) return reject("empty");
  if (cells.length > MAX_TERRAFORM_CELLS) return reject("too_many_cells");

  // Canonical order + dedupe so callers can't change results by ordering.
  const sorted = Int32Array.from(cells).sort();
  let n = 0;
  for (let i = 0; i < sorted.length; i++) if (i === 0 || sorted[i] !== sorted[i - 1]) sorted[n++] = sorted[i];
  const list = sorted.subarray(0, n);

  const enemyMask = player === NEUTRAL_PLAYER ? 0 : ~(1 << player) & 0xff;
  for (const c of list) {
    if (c < 0 || c >= world.cellCount) return reject("out_of_bounds", c);
    if (world.flags[c] & CellFlag.Bedrock || world.terrain[c] === TerrainType.Bedrock) return reject("bedrock", c);
    if (world.flags[c] & CellFlag.Footprint) return reject("footprint", c);
    if (world.anchor[c] & enemyMask) return reject("anchor_zone", c);
  }

  // Compute the new heights and the cost without touching the world.
  const changedCells: number[] = [];
  const before: number[] = [];
  let halves = 0;
  for (const c of list) {
    const oldH = world.heights[c];
    const newH = clampHeight(oldH + delta);
    if (newH === oldH) continue;
    changedCells.push(c);
    before.push(oldH);
    halves += levelCostHalves(world.baseHeights[c], oldH, newH) * Math.abs(newH - oldH);
  }
  if (changedCells.length === 0) return reject("no_change");

  const charge = opts.charge === true && player !== NEUTRAL_PLAYER;
  const cost = charge ? terraformCost(halves, opts.baseCost) : 0;
  if (charge && world.supply[player] < cost * 65536) return reject("insufficient_supply");

  // Apply.
  for (const c of changedCells) world.heights[c] = clampHeight(world.heights[c] + delta);
  const touched = touchedChunks(world, changedCells);
  world.regions.rebuildChunks(touched);

  if (!opts.skipConnectivity && !allHubsConnected(world)) {
    for (let i = 0; i < changedCells.length; i++) world.heights[changedCells[i]] = before[i];
    world.regions.rebuildChunks(touched);
    return reject("walls_in_hub");
  }

  // Commit.
  if (charge) world.supply[player] = (world.supply[player] - cost * 65536) | 0;
  for (const ch of touched) world.markChunkDirty(ch);
  return { ok: true, reason: "ok", cost, changed: changedCells.length, cell: -1 };
}

/** Sorted unique chunk ids containing `cells`. */
export function touchedChunks(world: World, cells: readonly number[]): number[] {
  const seen = new Uint8Array(world.chunkCount);
  const out: number[] = [];
  for (const c of cells) {
    const y = (c / world.width) | 0;
    const x = c - y * world.width;
    const ch = (y >> CHUNK_SHIFT) * world.chunksX + (x >> CHUNK_SHIFT);
    if (!seen[ch]) {
      seen[ch] = 1;
      out.push(ch);
    }
  }
  return out.sort((a, b) => a - b);
}

/**
 * Anti-wall-in rule: every hub must share a region-graph component with at least one
 * hub owned by a different player. Trivially true when there are no enemy hubs.
 */
export function allHubsConnected(world: World): boolean {
  const hubs = world.hubIds();
  if (hubs.length < 2) return true;
  const e = world.entities;
  const cells = hubs.map((id) => world.cellOfEntity(id));
  const comp = world.regions.componentsOf(cells);
  for (let i = 0; i < hubs.length; i++) {
    let hasEnemy = false;
    let ok = false;
    for (let j = 0; j < hubs.length; j++) {
      if (e.owner[hubs[j]] === e.owner[hubs[i]]) continue;
      hasEnemy = true;
      if (comp[i] >= 0 && comp[i] === comp[j]) {
        ok = true;
        break;
      }
    }
    if (hasEnemy && !ok) return false;
  }
  return true;
}
