/**
 * Transactional terrain edits: validate → apply → connectivity check → commit or roll back.
 * Nothing observable changes when a transaction is rejected.
 */
import {
  CHUNK_SHIFT,
  MAX_TERRAFORM_CELLS,
  NEUTRAL_PLAYER,
  TERRAFORM_BASE_COST,
  TERRAFORM_RAMP_DELTA,
} from "./constants.ts";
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
  | "allied_anchor_zone"
  | "no_change"
  | "insufficient_supply"
  | "walls_in_hub"
  /** Unitless edit on cells the player's team cannot see (ADR-0033). */
  | "not_visible";

export interface TerraformResult {
  ok: boolean;
  reason: TerraformReason;
  /** Supply charged (whole units). 0 when rejected or not charged. */
  cost: number;
  /** Number of cells whose height or ramp flag actually changed. */
  changed: number;
  /** First offending cell for rejections tied to a cell, else -1. */
  cell: number;
}

export interface TerraformPreview extends TerraformResult {
  /** Estimated Supply cost (whole units), even when rejected for insufficient_supply or walls_in_hub. */
  estimatedCost: number;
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
  /** Optional player→team table to distinguish allied anchor zones (review R24). */
  teams?: Uint8Array;
}

const rejectPreview = (reason: TerraformReason, cell = -1, estimatedCost = 0): TerraformPreview => ({
  ok: false,
  reason,
  cost: 0,
  changed: 0,
  cell,
  estimatedCost,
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

function runTerraform(
  world: World,
  cells: readonly number[],
  delta: number,
  opts: TerraformOptions,
  commit: boolean,
): TerraformPreview {
  const player = opts.player ?? NEUTRAL_PLAYER;
  if (cells.length === 0) return rejectPreview("empty");
  if (cells.length > MAX_TERRAFORM_CELLS) return rejectPreview("too_many_cells");

  // Canonical order + dedupe so callers can't change results by ordering.
  const sorted = Int32Array.from(cells).sort();
  let n = 0;
  for (let i = 0; i < sorted.length; i++) if (i === 0 || sorted[i] !== sorted[i - 1]) sorted[n++] = sorted[i];
  const list = sorted.subarray(0, n);

  const otherMask = player === NEUTRAL_PLAYER ? 0 : ~(1 << player) & 0xff;
  for (const c of list) {
    if (c < 0 || c >= world.cellCount) return rejectPreview("out_of_bounds", c);
    if (world.flags[c] & CellFlag.Bedrock || world.terrain[c] === TerrainType.Bedrock)
      return rejectPreview("bedrock", c);
    if (world.flags[c] & CellFlag.Footprint) return rejectPreview("footprint", c);
    const anchorMask = world.anchor[c] & otherMask;
    if (anchorMask) {
      if (opts.teams && player < opts.teams.length) {
        const myTeam = opts.teams[player];
        for (let q = 0; q < opts.teams.length; q++) {
          if (q !== player && (anchorMask & (1 << q)) !== 0 && opts.teams[q] === myTeam) {
            return rejectPreview("allied_anchor_zone", c);
          }
        }
      }
      return rejectPreview("anchor_zone", c);
    }
  }

  const rampMode = delta === TERRAFORM_RAMP_DELTA;
  // Compute the new heights/flags and the cost without touching the world.
  const changedCells: number[] = [];
  const before: number[] = [];
  let halves = 0;
  if (rampMode) {
    for (const c of list) {
      if ((world.flags[c] & CellFlag.Ramp) !== 0) continue;
      changedCells.push(c);
      before.push(world.flags[c]);
      halves += 2; // 1x per cell
    }
  } else {
    for (const c of list) {
      const oldH = world.heights[c];
      const newH = clampHeight(oldH + delta);
      if (newH === oldH) continue;
      changedCells.push(c);
      before.push(oldH);
      halves += levelCostHalves(world.baseHeights[c], oldH, newH) * Math.abs(newH - oldH);
    }
  }
  if (changedCells.length === 0) return rejectPreview("no_change");

  const charge = opts.charge === true && player !== NEUTRAL_PLAYER;
  const estimatedCost = terraformCost(halves, opts.baseCost);
  const cost = charge ? estimatedCost : 0;
  if (charge && world.supply[player] < cost * 65536) return rejectPreview("insufficient_supply", -1, estimatedCost);

  // Stage into world to test connectivity.
  if (rampMode) {
    for (const c of changedCells) world.flags[c] |= CellFlag.Ramp;
  } else {
    for (const c of changedCells) world.heights[c] = clampHeight(world.heights[c] + delta);
  }
  const touched = touchedChunks(world, changedCells);
  const savedFast = world.regions.fastSkips;
  const savedFull = world.regions.fullChecks;
  const savedVisited = world.regions.lastVisited;
  const rollback = () => {
    if (rampMode) {
      for (let i = 0; i < changedCells.length; i++) world.flags[changedCells[i]] = before[i];
    } else {
      for (let i = 0; i < changedCells.length; i++) world.heights[changedCells[i]] = before[i];
    }
    world.regions.rebuildChunks(touched, false);
    if (!commit) {
      world.regions.fastSkips = savedFast;
      world.regions.fullChecks = savedFull;
      world.regions.lastVisited = savedVisited;
    }
  };

  if (opts.skipConnectivity) {
    if (!commit) {
      if (rampMode) {
        for (let i = 0; i < changedCells.length; i++) world.flags[changedCells[i]] = before[i];
      } else {
        for (let i = 0; i < changedCells.length; i++) world.heights[changedCells[i]] = before[i];
      }
    } else {
      world.regions.rebuildChunks(touched, false);
      if (charge) world.supply[player] = (world.supply[player] - cost * 65536) | 0;
      for (const ch of touched) world.markChunkDirty(ch);
    }
    return { ok: true, reason: "ok", cost, changed: changedCells.length, cell: -1, estimatedCost };
  }

  // Only run the global region-graph BFS when local regions split or a border edge was lost (FL-019).
  const mayHaveShrunk = world.regions.rebuildChunks(touched, true);
  if (mayHaveShrunk && !allHubsConnected(world)) {
    rollback();
    return rejectPreview("walls_in_hub", -1, estimatedCost);
  }

  if (!commit) {
    rollback();
    return { ok: true, reason: "ok", cost, changed: changedCells.length, cell: -1, estimatedCost };
  }

  // Commit.
  if (charge) world.supply[player] = (world.supply[player] - cost * 65536) | 0;
  for (const ch of touched) world.markChunkDirty(ch);
  return { ok: true, reason: "ok", cost, changed: changedCells.length, cell: -1, estimatedCost };
}

/**
 * Applies `delta` levels (or places a ramp when `delta === 0`) to every cell in `cells` as ONE transaction.
 *
 * Rejected (and fully rolled back) if any cell is out of bounds, bedrock, under a
 * building footprint, inside another player's anchor zone, if the player cannot pay, or if
 * afterwards any hub can no longer reach every other hub (anti-wall-in, review R24).
 */
export function applyTerraform(
  world: World,
  cells: readonly number[],
  delta: number,
  opts: TerraformOptions = {},
): TerraformResult {
  const r = runTerraform(world, cells, delta, opts, true);
  return { ok: r.ok, reason: r.reason, cost: r.cost, changed: r.changed, cell: r.cell };
}

/**
 * Read-only validation and cost estimate for a terraform edit (FL-031).
 * Shares the exact logic of `applyTerraform` and leaves `world` byte-identical.
 */
export function previewTerraform(
  world: World,
  cells: readonly number[],
  delta: number,
  opts: TerraformOptions = {},
): TerraformPreview {
  return runTerraform(world, cells, delta, opts, false);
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
 * Anti-wall-in rule (review R24): every hub must share a region-graph component with
 * every other hub (allies included). Trivially true when there are fewer than 2 hubs.
 */
export function allHubsConnected(world: World): boolean {
  const hubs = world.hubIds();
  if (hubs.length < 2) return true;
  const cells = hubs.map((id) => world.cellOfEntity(id));
  const comp = world.regions.componentsOf(cells);
  const first = comp[0];
  if (first < 0) return false;
  for (let i = 1; i < hubs.length; i++) {
    if (comp[i] !== first) return false;
  }
  return true;
}
