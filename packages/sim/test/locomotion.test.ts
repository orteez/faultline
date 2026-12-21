import { performance } from "node:perf_hooks";
import { fromInt, length } from "@faultline/fixed";
import { CommandKind } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { CELL_POS_SHIFT, DOZER_INTERRUPT_TICKS, TERRAFORM_RAMP_DELTA, UNIT_RADIUS_Q16 } from "../src/constants.ts";
import { EntityType, Order } from "../src/entities.ts";
import { cellIndex } from "../src/heightfield.ts";
import { Sim } from "../src/sim.ts";
import { damageEntity } from "../src/systems.ts";
import { CellFlag } from "../src/terrain.ts";

/**
 * Wall-clock budgets are only meaningful without competing test workers, so they are asserted by
 * `pnpm test:perf` (serial, its own CI step) and only reported by the normal unit run.
 */
const PERF_BUDGETS = process.env.FAULTLINE_PERF === "1";

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
}

describe("FL-015 unit locomotion (separation + arrival)", () => {
  it("300 units reach a shared goal without overlap > 0.5 r and locomotion stays fast", () => {
    const sim = new Sim({ seed: 101, width: 128, height: 128, players: 2 });
    // Flatten the middle so the test isolates locomotion, separation, and arrival cleanly.
    sim.world.heights.fill(3);
    sim.world.baseHeights.fill(3);
    sim.world.terrain.fill(0);
    sim.world.regions.rebuildAll();

    // Remove starting units so exactly 300 test units exist for player 0.
    const e = sim.world.entities;
    for (let id = 0; id < e.highWater; id++) {
      if (e.alive[id] && e.isUnit(id)) e.destroy(id);
    }

    const rifle = sim.content.unitForRole(sim.players.faction[0], "starterInfantry");
    const ids: number[] = [];
    // Spawn 300 units in a 20×15 grid around (40 m, 60 m).
    for (let i = 0; i < 300; i++) {
      const col = i % 20;
      const row = (i / 20) | 0;
      const id = sim.spawnUnit(rifle, 0, fromInt(28 + col * 2), fromInt(48 + row * 2));
      ids.push(id);
    }

    const goalX = fromInt(150);
    const goalY = fromInt(128);
    // Protocol caps Move commands at 255 units per command.
    sim.enqueue(0, [
      { kind: CommandKind.Move, player: 0, flags: 0, units: ids.slice(0, 200), x: goalX, y: goalY },
      { kind: CommandKind.Move, player: 0, flags: 0, units: ids.slice(200), x: goalX, y: goalY },
    ]);

    const stepMs: number[] = [];
    for (let t = 0; t < 900; t++) {
      const t0 = performance.now();
      sim.step();
      if (t >= 20 && t < 320) stepMs.push(performance.now() - t0);
    }

    // All 300 units should have arrived & settled near the goal (a 300-unit disc has radius ~15 m; allow 28 m).
    const maxRadius = fromInt(28);
    let movingCount = 0;
    for (const id of ids) {
      if (e.moving[id]) movingCount++;
      const dist = length(e.posX[id] - goalX, e.posY[id] - goalY);
      expect(dist).toBeLessThanOrEqual(maxRadius);
    }
    expect(movingCount).toBe(0);

    // No pair may overlap by more than 0.5 r → minimum center distance >= 1.5 r.
    const minAllowed = Math.trunc((UNIT_RADIUS_Q16 * 3) / 2);
    let minPair = Number.POSITIVE_INFINITY;
    let badPairs = 0;
    for (let i = 0; i < ids.length; i++) {
      const a = ids[i];
      for (let j = i + 1; j < ids.length; j++) {
        const b = ids[j];
        const d = length(e.posX[a] - e.posX[b], e.posY[a] - e.posY[b]);
        if (d < minPair) minPair = d;
        if (d < minAllowed) badPairs++;
      }
    }
    const p50 = pct(stepMs, 0.5);
    const p95 = pct(stepMs, 0.95);
    console.log(
      `[FL-015] 300 units: settled, minPair ${(minPair / 65536).toFixed(3)} m (min ${(minAllowed / 65536).toFixed(3)} m), full-tick p50 ${p50.toFixed(3)} ms, p95 ${p95.toFixed(3)} ms`,
    );
    expect(badPairs).toBe(0);
    // Target: locomotion ≤ 4 ms p95, full tick ≤ 8 ms p95.
    if (PERF_BUDGETS) {
      expect(p50).toBeLessThanOrEqual(4);
      expect(p95).toBeLessThanOrEqual(8);
    }
  });
});

describe("FL-021 Dozer raise/lower/ramp and 2 s damage interrupt (review R50)", () => {
  function setupDozerSim() {
    // Use rook (no terraformSpeedPct bonus) so base action duration is exactly 120 ticks (6 s).
    const sim = new Sim({
      seed: 77,
      width: 64,
      height: 64,
      players: [{ leader: "rook" }, { leader: "mara" }],
      startingSupply: 1000,
    });
    sim.world.heights.fill(3);
    sim.world.baseHeights.fill(3);
    sim.world.terrain.fill(0);
    // Clear bedrock lane flags so (32, 32) is editable, preserving hub footprints.
    for (let i = 0; i < sim.world.flags.length; i++) sim.world.flags[i] &= CellFlag.Footprint;
    sim.world.regions.rebuildAll();
    // Remove starting squads so enemy units don't interfere with the Dozer test.
    const e = sim.world.entities;
    for (let id = 0; id < e.highWater; id++) if (e.alive[id] && e.isUnit(id)) e.destroy(id);

    const dozerDef = sim.content.unitForRole(sim.players.faction[0], "terraformer");
    // Spawn a Dozer right next to (32, 32) so it is already in reach.
    const dozer = sim.spawnUnit(dozerDef, 0, fromInt(32 * 2 + 1), fromInt(32 * 2 + 1));
    expect(sim.world.entities.type[dozer]).toBe(EntityType.Dozer);
    return { sim, dozer };
  }

  it("raises, lowers, and builds a 3x3 ramp in 6 s (120 ticks) via Terraform commands", () => {
    const { sim, dozer } = setupDozerSim();
    const targetCell = cellIndex(sim.world, 32, 32);

    // 1. Raise 3x3
    sim.step([{ kind: CommandKind.Terraform, player: 0, unit: dozer, cx: 32, cy: 32, radius: 1, delta: 1 }]);
    expect(sim.world.entities.order[dozer]).toBe(Order.Terraform);
    // 119 more ticks → completes on tick 120 (total 120 ticks of work).
    sim.run(118);
    expect(sim.world.heights[targetCell]).toBe(3);
    sim.step();
    expect(sim.world.heights[targetCell]).toBe(4);
    expect(sim.world.entities.order[dozer]).toBe(Order.Idle);

    // 2. Lower 3x3
    sim.step([{ kind: CommandKind.Terraform, player: 0, unit: dozer, cx: 32, cy: 32, radius: 1, delta: -1 }]);
    sim.run(119);
    expect(sim.world.heights[targetCell]).toBe(3);

    // 3. Build ramp (delta = 0)
    sim.step([
      { kind: CommandKind.Terraform, player: 0, unit: dozer, cx: 32, cy: 32, radius: 1, delta: TERRAFORM_RAMP_DELTA },
    ]);
    sim.run(119);
    expect(sim.world.flags[targetCell] & CellFlag.Ramp).toBe(CellFlag.Ramp);
    expect(sim.world.entities.posX[dozer] >> CELL_POS_SHIFT).toBe(32);
  });

  it("interrupts a Dozer job deterministically for 40 ticks (2 s) after taking damage", () => {
    const { sim, dozer } = setupDozerSim();
    const e = sim.world.entities;
    const targetCell = cellIndex(sim.world, 32, 32);

    sim.step([{ kind: CommandKind.Terraform, player: 0, unit: dozer, cx: 32, cy: 32, radius: 1, delta: 1 }]);
    // Let Dozer work 50 ticks (jobProgress === 51 after 51 ticks).
    sim.run(50);
    expect(e.jobProgress[dozer]).toBe(51);

    // Inflict 10 damage on tick 51 → lastHit becomes 51.
    const hitTick = sim.tick;
    damageEntity(sim, dozer, 10, 1, 0, -1);
    expect(e.lastHit[dozer]).toBe(hitTick);

    // During ticks [hitTick, hitTick + 39], jobProgress stays 0.
    for (let i = 0; i < DOZER_INTERRUPT_TICKS; i++) {
      sim.step();
      expect(e.jobProgress[dozer]).toBe(0);
    }

    // At tick hitTick + 40, work resumes (jobProgress === 1).
    sim.step();
    expect(e.jobProgress[dozer]).toBe(1);

    // Remaining 119 ticks complete the edit.
    sim.run(118);
    expect(sim.world.heights[targetCell]).toBe(3);
    sim.step();
    expect(sim.world.heights[targetCell]).toBe(4);
  });
});
