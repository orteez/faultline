import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadMap } from "../src/maps.ts";
import { createMatchSim } from "../src/match.ts";
import { BotView } from "../src/view.ts";

const city = fileURLToPath(new URL("../../../maps/overgrown-city.fmap", import.meta.url));

describe("bot view of an even-width mirrored map", () => {
  it("gives each side control points that mirror the other's", async () => {
    await loadMap(city);
    const { sim } = createMatchSim({
      seed: 1,
      map: city,
      players: [
        { leader: "terra", bot: "normal" },
        { leader: "mara", bot: "normal" },
      ],
    });
    const cells = (player: number, mirror: boolean) =>
      new BotView(sim, player)
        .controlPoints()
        .map((p) => `${mirror ? sim.world.width - 1 - p.x : p.x},${p.y}`)
        .sort();
    expect(cells(1, true)).toEqual(cells(0, false));
  });
});
