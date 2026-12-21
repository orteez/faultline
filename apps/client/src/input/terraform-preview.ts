/**
 * Client-side terraform preview mirror (FL-031): keeps a lightweight `@faultline/sim` World
 * synced from `SimClient` terrain/flag updates and snapshots, and evaluates `previewTerraform`
 * so the green/red ghost, Supply cost, and rejection reason match the simulation 100%.
 */
import {
  cellsInSquare,
  EntityType,
  previewTerraform,
  SNAPSHOT_HEADER,
  SNAPSHOT_STRIDE,
  SnapField,
  TERRAFORM_BASE_COST,
  TERRAFORM_RAMP_DELTA,
  type TerraformPreview,
  type TerraformReason,
  World,
} from "@faultline/sim";

export type TerraformBrushMode = "off" | "raise" | "lower" | "ramp";

export interface PreviewSummary extends TerraformPreview {
  mode: Exclude<TerraformBrushMode, "off">;
  /** Human-readable tooltip line (mode, Supply cost, and rejection reason when invalid). */
  tooltip: string;
}

export const REASON_LABELS: Readonly<Record<TerraformReason, string>> = {
  ok: "Valid",
  empty: "Empty selection",
  out_of_bounds: "Out of bounds",
  not_visible: "Out of sight",
  too_many_cells: "Area too large",
  bedrock: "Protected bedrock",
  footprint: "Blocked by structure",
  anchor_zone: "Protected anchor zone",
  allied_anchor_zone: "Ally base zone",
  no_change: "Already at limit",
  insufficient_supply: "Not enough Supply",
  walls_in_hub: "Would wall in a hub",
};

export function modeOfDelta(delta: number): Exclude<TerraformBrushMode, "off"> {
  if (delta === TERRAFORM_RAMP_DELTA) return "ramp";
  return delta > 0 ? "raise" : "lower";
}

export function formatPreviewTooltip(preview: TerraformPreview, delta: number): string {
  const mode = modeOfDelta(delta);
  const verb = mode === "raise" ? "▲ Raise" : mode === "lower" ? "▼ Lower" : "▰ Ramp";
  if (preview.ok) {
    return preview.estimatedCost > 0 ? `${verb} · ${preview.estimatedCost} Supply` : verb;
  }
  const reason =
    preview.reason === "no_change" && mode === "ramp"
      ? "Already a ramp"
      : preview.reason === "insufficient_supply"
        ? `Need ${preview.estimatedCost} Supply`
        : REASON_LABELS[preview.reason];
  const costSuffix =
    preview.reason === "walls_in_hub" && preview.estimatedCost > 0 ? ` (${preview.estimatedCost} Supply)` : "";
  return `✕ ${reason}${costSuffix}`;
}

export interface MirrorInit {
  width: number;
  height: number;
  players?: number;
  heights: Uint8Array;
  baseHeights: Uint8Array;
  terrain: Uint8Array;
  flags: Uint8Array;
  anchor: Uint8Array;
  dozerCost?: number;
}

/**
 * Mirrors terrain, flags, anchor zones, supply, and hub locations from the sim worker
 * so `previewTerraform` runs locally on the main thread with zero worker round-trip.
 */
export class TerraformPreviewer {
  readonly world: World;
  readonly dozerCost: number;
  private lastHubHash = -1;

  constructor(init: MirrorInit) {
    this.world = new World({ width: init.width, height: init.height, players: init.players ?? 8 });
    this.world.heights.set(init.heights);
    this.world.baseHeights.set(init.baseHeights);
    this.world.terrain.set(init.terrain);
    this.world.flags.set(init.flags);
    this.world.anchor.set(init.anchor);
    this.world.regions.rebuildAll();
    this.dozerCost = init.dozerCost ?? TERRAFORM_BASE_COST;
  }

  /** Sync dirty terrain chunks (heights, terrain, flags) from `SimClient` arrays and refresh regions. */
  syncChunks(chunks: readonly number[], heights: Uint8Array, terrain: Uint8Array, flags: Uint8Array): void {
    if (chunks.length === 0) return;
    this.world.heights.set(heights);
    this.world.terrain.set(terrain);
    this.world.flags.set(flags);
    this.world.regions.rebuildChunks(chunks, false);
  }

  /** Sync current hubs and player supply from the latest render snapshot. */
  syncSnapshot(snapshot: Int32Array): void {
    for (let p = 0; p < 8; p++) this.world.supply[p] = snapshot[4 + p] ?? 0;

    // Fast fingerprint over hubs so we only touch EntityStore when hubs are added/destroyed.
    const count = snapshot[1] ?? 0;
    let hash = 2166136261;
    let hubs = 0;
    for (let i = 0; i < count; i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      if (snapshot[o + SnapField.Type] !== EntityType.Hub) continue;
      hubs++;
      hash = Math.imul(hash ^ (snapshot[o + SnapField.Id] ?? 0), 16777619);
      hash = Math.imul(hash ^ (snapshot[o + SnapField.Owner] ?? 0), 16777619);
      hash = Math.imul(hash ^ (snapshot[o + SnapField.X] ?? 0), 16777619);
      hash = Math.imul(hash ^ (snapshot[o + SnapField.Y] ?? 0), 16777619);
    }
    hash = Math.imul(hash ^ hubs, 16777619) >>> 0;
    if (hash === this.lastHubHash) return;
    this.lastHubHash = hash;

    const e = this.world.entities;
    for (let id = 0; id < e.highWater; id++) if (e.alive[id]) e.destroy(id);
    for (let i = 0; i < count; i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      if (snapshot[o + SnapField.Type] !== EntityType.Hub) continue;
      e.create(
        EntityType.Hub,
        snapshot[o + SnapField.Owner] ?? 0,
        snapshot[o + SnapField.X] ?? 0,
        snapshot[o + SnapField.Y] ?? 0,
        snapshot[o + SnapField.Hp] ?? 1,
      );
    }
  }

  /** Evaluates a brush edit at `(cx, cy)` with Chebyshev radius `radius` and `delta` (+1, -1, 0=ramp). */
  preview(
    cx: number,
    cy: number,
    radius: number,
    delta: number,
    player: number,
    charge = true,
    teams?: Uint8Array,
  ): PreviewSummary {
    const cells =
      cx < 0 || cy < 0 || cx >= this.world.width || cy >= this.world.height
        ? [-1]
        : cellsInSquare(this.world, cx, cy, radius);
    const res = previewTerraform(this.world, cells, delta, {
      player,
      charge,
      baseCost: this.dozerCost,
      teams,
    });
    return {
      ...res,
      mode: modeOfDelta(delta),
      tooltip: formatPreviewTooltip(res, delta),
    };
  }
}
