import { Rng } from "@faultline/fixed";
import { CommandKind, NO_UNIT } from "@faultline/protocol";
import { Sim, SNAPSHOT_INTS, writeSnapshot } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { formatPreviewTooltip, TerraformPreviewer } from "../src/input/terraform-preview.ts";

describe("FL-031 TerraformPreviewer (100% sim parity)", () => {
  it("matches live Sim terraform result 100% across 500 random edits (raise, lower, ramp)", () => {
    const sim = new Sim({
      seed: 20261217,
      width: 64,
      height: 64,
      players: 2,
      startingSupply: 1500,
      chargeTerraform: true,
    });
    const w = sim.world;
    const previewer = new TerraformPreviewer({
      width: w.width,
      height: w.height,
      players: sim.config.players,
      heights: w.heights.slice(),
      baseHeights: w.baseHeights.slice(),
      terrain: w.terrain.slice(),
      flags: w.flags.slice(),
      anchor: w.anchor.slice(),
      dozerCost: sim.content.dozerCost,
    });
    const snap = new Int32Array(SNAPSHOT_INTS);
    const rng = new Rng(9001);
    const deltas = [-1, 0, 1];
    const reasonsSeen = new Set<string>();
    let okCount = 0;
    let rejectCount = 0;

    for (let i = 0; i < 500; i++) {
      const player = i & 1;
      const cx = rng.nextRange(0, w.width);
      const cy = rng.nextRange(0, w.height);
      const radius = 1;
      const delta = deltas[rng.nextRange(0, deltas.length)] as number;

      // Sync snapshot just like SimClient receives before evaluating preview.
      writeSnapshot(sim, snap);
      previewer.syncSnapshot(snap);
      const ghost = previewer.preview(cx, cy, radius, delta, player, true);

      // Apply the exact same command through Sim.
      sim.step([
        {
          kind: CommandKind.Terraform,
          player,
          unit: NO_UNIT,
          cx,
          cy,
          radius,
          delta,
        },
      ]);
      const ev = sim.events.find((e) => e.type === "terraform");
      expect(ev).toBeDefined();
      if (ev?.type === "terraform") {
        expect(ghost.ok).toBe(ev.ok);
        expect(ghost.reason).toBe(ev.reason);
        expect(ghost.cost).toBe(ev.cost);
        reasonsSeen.add(ev.reason);
        if (ev.ok) okCount++;
        else rejectCount++;
      }

      // Sync dirty chunks from Sim just like SimClient.onTerrain does.
      const dirty = w.takeDirtyChunks();
      if (dirty.length > 0) previewer.syncChunks(dirty, w.heights, w.terrain, w.flags);
    }

    expect(okCount).toBeGreaterThan(50);
    expect(rejectCount).toBeGreaterThan(20);
    expect(reasonsSeen.has("ok")).toBe(true);
    expect(reasonsSeen.has("bedrock") || reasonsSeen.has("anchor_zone") || reasonsSeen.has("insufficient_supply")).toBe(
      true,
    );
  });

  it("formats human-readable tooltips for valid edits and every rejection reason", () => {
    expect(formatPreviewTooltip({ ok: true, reason: "ok", cost: 30, estimatedCost: 30, changed: 9, cell: -1 }, 1)).toBe(
      "▲ Raise · 30 Supply",
    );
    expect(
      formatPreviewTooltip({ ok: true, reason: "ok", cost: 45, estimatedCost: 45, changed: 9, cell: -1 }, -1),
    ).toBe("▼ Lower · 45 Supply");
    expect(formatPreviewTooltip({ ok: true, reason: "ok", cost: 30, estimatedCost: 30, changed: 9, cell: -1 }, 0)).toBe(
      "▰ Ramp · 30 Supply",
    );
    expect(
      formatPreviewTooltip(
        { ok: false, reason: "insufficient_supply", cost: 0, estimatedCost: 45, changed: 0, cell: -1 },
        1,
      ),
    ).toBe("✕ Need 45 Supply");
    expect(
      formatPreviewTooltip({ ok: false, reason: "walls_in_hub", cost: 0, estimatedCost: 30, changed: 0, cell: -1 }, 1),
    ).toBe("✕ Would wall in a hub (30 Supply)");
    expect(
      formatPreviewTooltip({ ok: false, reason: "bedrock", cost: 0, estimatedCost: 0, changed: 0, cell: 10 }, 1),
    ).toBe("✕ Protected bedrock");
  });

  it("distinguishes allied_anchor_zone from enemy anchor_zone when teams are provided", () => {
    const sim = new Sim({
      seed: 20261218,
      width: 64,
      height: 64,
      players: [
        { leader: "terra", team: 0 },
        { leader: "kade", team: 0 },
        { leader: "sylva", team: 1 },
        { leader: "vex", team: 1 },
      ],
      startingSupply: 1000,
      chargeTerraform: true,
    });
    const w = sim.world;
    const previewer = new TerraformPreviewer({
      width: w.width,
      height: w.height,
      players: 4,
      heights: w.heights.slice(),
      baseHeights: w.baseHeights.slice(),
      terrain: w.terrain.slice(),
      flags: w.flags.slice(),
      anchor: w.anchor.slice(),
      dozerCost: sim.content.dozerCost,
    });
    const snap = new Int32Array(SNAPSHOT_INTS);
    writeSnapshot(sim, snap);
    previewer.syncSnapshot(snap);

    const findAnchorCell = (bit: number): [number, number] => {
      for (let i = 0; i < w.anchor.length; i++) {
        if ((w.anchor[i] & bit) !== 0 && (w.anchor[i] & 1) === 0) {
          return [i % w.width, Math.floor(i / w.width)];
        }
      }
      throw new Error(`missing anchor cell for bit ${bit}`);
    };

    const teams = new Uint8Array([0, 0, 1, 1]);
    const [ax, ay] = findAnchorCell(1 << 1);
    const allyPreview = previewer.preview(ax, ay, 0, 1, 0, true, teams);
    expect(allyPreview.ok).toBe(false);
    expect(allyPreview.reason).toBe("allied_anchor_zone");
    expect(allyPreview.tooltip).toBe("✕ Ally base zone");

    const [ex, ey] = findAnchorCell(1 << 2);
    const enemyPreview = previewer.preview(ex, ey, 0, 1, 0, true, teams);
    expect(enemyPreview.ok).toBe(false);
    expect(enemyPreview.reason).toBe("anchor_zone");
    expect(enemyPreview.tooltip).toBe("✕ Protected anchor zone");
  });
});
