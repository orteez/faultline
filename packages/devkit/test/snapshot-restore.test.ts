/**
 * Guard for ADR-0014 §2: restoring a golden replay mid-way continues bit-identically, including
 * from ticks that end with a terrain edit pathing has not consumed yet.
 */
import type { Command } from "@faultline/protocol";
import { deserializeSimState, type Sim, serializeSimState } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { paths } from "../src/paths.ts";
import { listGoldens } from "../src/replay/golden.ts";
import { createSim } from "../src/replay/run.ts";

const CONTINUE_TICKS = 300;
/** Snapshot ticks taken from every golden, besides those with a pending edit: early, half-way and at the end. */
const fixedTicks = (ticks: number) => new Set([200, ticks >> 1, ticks]);
const PENDING_PER_GOLDEN = 1;

/** True when a terrain edit is still waiting for the next pathing update. */
function hasPendingEdit(sim: Sim): boolean {
  const p = sim.pathing as unknown as { pathKey: Uint16Array; keyOf(cell: number): number };
  return p.pathKey.some((key, cell) => key !== p.keyOf(cell));
}

describe("golden replays restored from snapshots", () => {
  const goldens = listGoldens(paths.goldenDir);
  let pendingSnapshots = 0;

  for (const { file, doc } of goldens) {
    it(`${file} continues identically`, () => {
      const turns = new Map<number, Command[]>(doc.commands.map((t) => [t.tick, t.commands]));
      const sim = createSim(doc);
      const commandsAt = (tick: number) => turns.get(tick) ?? [];
      const restores: { tick: number; sim: Sim }[] = [];
      let pending = 0;
      const fixed = fixedTicks(doc.ticks);
      const last = Math.max(...fixed);
      // Every restore runs beside the original until it is CONTINUE_TICKS old.
      while (sim.tick < last || restores.length > 0) {
        const cmds = commandsAt(sim.tick);
        sim.step(cmds);
        const hash = sim.stateHash();
        for (let i = restores.length - 1; i >= 0; i--) {
          const r = restores[i];
          r.sim.step(cmds);
          expect(r.sim.stateHash(), `tick ${sim.tick}, restored at ${r.tick}`).toBe(hash);
          if (sim.tick - r.tick < CONTINUE_TICKS) continue;
          expect(serializeSimState(r.sim), `bytes, restored at ${r.tick}`).toEqual(serializeSimState(sim));
          restores.splice(i, 1);
        }
        if (sim.tick > last) continue;
        const isPending = pending < PENDING_PER_GOLDEN && hasPendingEdit(sim);
        if (!isPending && !fixed.has(sim.tick)) continue;
        if (isPending) pending++;
        const first = deserializeSimState(serializeSimState(sim), sim.content.source);
        restores.push({ tick: sim.tick, sim: first });
        // A snapshot of a restored sim must be as good.
        const second = deserializeSimState(serializeSimState(first), sim.content.source);
        restores.push({ tick: sim.tick, sim: second });
      }
      pendingSnapshots += pending;
      // Two restored sims per snapshot tick; the parallel suite is several times slower than this file alone.
    }, 30_000);
  }

  it("covered goldens and pending edits", () => {
    expect(goldens.length).toBeGreaterThan(0);
    expect(pendingSnapshots).toBeGreaterThan(0);
  });
});
