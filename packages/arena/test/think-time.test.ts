import { Rng } from "@faultline/fixed";
import { expect, it } from "vitest";
import { type BotContext, getBot } from "../src/bots/index.ts";
import { botSeed, createMatchSim } from "../src/match.ts";
import { BotView } from "../src/view.ts";

const ENTITIES = 400;
/** Past the opening, so that the bots have a base, an army and powers to think about. */
const WARMUP_TICKS = 3000;
const THINK_INTERVAL = 10;
const THINKS = 60;

/** p95 in ms of one bot's think while the match is held at 400 or more entities. */
function thinkP95(bot: string): { p95: number; commands: number } {
  const players = [
    { leader: "terra", bot },
    { leader: "sylva", bot },
  ];
  const { sim } = createMatchSim({ seed: 3, players, fog: true });
  const e = sim.world.entities;
  const bots = players.map((_, p) => ({
    think: getBot(bot),
    view: new BotView(sim, p),
    ctx: { rng: new Rng(botSeed(3, p)), params: {}, mem: {} } as BotContext,
  }));
  const alive = () => e.alive.subarray(0, e.highWater).reduce((n, a) => n + a, 0);

  /** Replaces losses with tanks around both hubs, so that both armies stay large and in contact. */
  const topUp = () => {
    const missing = ENTITIES - alive();
    for (let k = 0; k < missing; k++) {
      const p = k % 2;
      const hub = bots[p].view.myHubs()[0];
      if (hub === undefined) throw new Error(`${bot}: slot ${p} lost its hub before the measurement ended`);
      const tank = sim.content.unitForRole(sim.players.faction[p], "mainTank");
      const cell = 2 * 65536;
      sim.spawnUnit(
        tank,
        p,
        e.posX[hub] + ((k % 21) - 10) * cell,
        e.posY[hub] + ((Math.floor(k / 21) % 11) - 5) * cell,
      );
    }
    expect(alive()).toBeGreaterThanOrEqual(ENTITIES);
  };

  const times: number[] = [];
  let commands = 0;
  while (times.length < THINKS * 2) {
    if (sim.tick % THINK_INTERVAL === 0) {
      const measuring = sim.tick >= WARMUP_TICKS;
      if (measuring) topUp();
      for (const [p, b] of bots.entries()) {
        const t0 = performance.now();
        const cmds = b.think(b.view, b.ctx);
        const ms = performance.now() - t0;
        if (measuring) {
          times.push(ms);
          commands += cmds.length;
        }
        for (const c of cmds) c.player = p;
        if (cmds.length > 0) sim.enqueue(sim.tick + 3, cmds);
      }
    }
    sim.step();
  }
  times.sort((a, b) => a - b);
  return { p95: times[Math.floor(times.length * 0.95)], commands };
}

// ADR-0032: a bot runs on a player's machine beside their own sim. Best of three, so that a busy machine
// does not fail it; a think that got slower is slow in every run.
it.each(["easy", "normal", "hard", "brutal"])(
  "%s thinks in at most 2 ms (p95) at 400 entities",
  (bot) => {
    const runs = [thinkP95(bot), thinkP95(bot), thinkP95(bot)];
    expect(runs[0].commands).toBeGreaterThan(0);
    expect(Math.min(...runs.map((r) => r.p95))).toBeLessThanOrEqual(2);
  },
  30_000,
);
