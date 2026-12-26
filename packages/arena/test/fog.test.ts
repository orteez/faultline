import { describe, expect, it } from "vitest";
import { createMatchSim, type MatchSpec, replayMatch, runMatch } from "../src/match.ts";
import { BotView } from "../src/view.ts";

const spec = (seed: number, first: string, second: string): MatchSpec => ({
  seed,
  fog: true,
  players: [
    { leader: "terra", bot: first },
    { leader: "sylva", bot: second },
  ],
  // 20 minutes: a match that runs to the 11–15 minute target must not count as a draw.
  maxTicks: 24_000,
  botInterval: 4,
});

describe("bots under fog of war (ADR-0033)", () => {
  it("BotView hides enemies the team cannot see", () => {
    const fogged = createMatchSim(spec(3, "hard", "easy")).sim;
    const open = createMatchSim({ ...spec(3, "hard", "easy"), fog: false }).sim;
    expect(new BotView(open, 0).enemyUnits().length).toBeGreaterThan(0);
    expect(new BotView(fogged, 0).enemyUnits()).toEqual([]);
    expect(new BotView(fogged, 0).enemyHubs()).toEqual([]);
  });

  it("hard still beats easy from both slots and the match replays", () => {
    for (const seed of [1, 2]) {
      expect(runMatch(spec(seed, "hard", "easy")).winner).toBe(0);
      expect(runMatch(spec(seed, "easy", "hard")).winner).toBe(1);
    }
    const a = runMatch({ ...spec(1, "hard", "easy"), recordReplay: true });
    expect(replayMatch(a.replay as NonNullable<typeof a.replay>).finalHash).toBe(a.finalHash);
  }, 30_000);
});
