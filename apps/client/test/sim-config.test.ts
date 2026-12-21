import { readFileSync } from "node:fs";
import { decodeMap, toSimMap } from "@faultline/map";
import { validateDescriptor } from "@faultline/protocol";
import { fnv1aBytes, Sim } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { type LoadedMap, matchConfig, proposeDescriptor } from "../src/sim-config.ts";

const bytes = new Uint8Array(readFileSync(new URL("../../../maps/sunlit-canyon.fmap", import.meta.url)));
const map: LoadedMap = {
  id: "sunlit-canyon",
  hash: fnv1aBytes(bytes),
  map: toSimMap(decodeMap(bytes)),
  mapBiome: "canyon",
};

const descriptor = proposeDescriptor({
  matchId: "m1",
  seed: 7,
  map,
  slots: [
    { leader: "mara", team: 0 },
    { leader: "terra", team: 1 },
  ],
  disasters: "light",
});

describe("matchConfig", () => {
  it("takes every setup choice from the descriptor and map", () => {
    expect(validateDescriptor(descriptor)).toEqual(descriptor);
    const config = matchConfig(descriptor, map);
    expect(config).toMatchObject({
      seed: 7,
      players: [
        { leader: "mara", team: 0 },
        { leader: "terra", team: 1 },
      ],
      mode: "1v1",
      disasters: "light",
      biome: "canyon",
      map: map.map,
    });
    expect(new Sim(config).stateHash()).toBe(new Sim(matchConfig(descriptor, map)).stateHash());
  });

  it("never substitutes a map", () => {
    expect(() => matchConfig(descriptor, null)).toThrow(/not available/);
    expect(() => matchConfig(descriptor, { ...map, hash: map.hash + 1 })).toThrow(/differs/);
    expect(() => matchConfig(descriptor, { ...map, id: "snow-ridge" })).toThrow(/not available/);
  });

  it("builds an explicitly procedural match without a map", () => {
    const procedural = { ...descriptor, map: { id: "procedural", hash: 0 } };
    expect(matchConfig(procedural, map).map).toBeUndefined();
  });

  it("rejects another game version", () => {
    const stale = { ...descriptor, versions: { ...descriptor.versions, content: descriptor.versions.content + 1 } };
    expect(() => matchConfig(stale, map)).toThrow(/version/);
  });

  it("marks later slots as bots when asked", () => {
    const local = proposeDescriptor({
      matchId: "a b!",
      seed: 1,
      map,
      slots: [
        { leader: "terra", team: 0 },
        { leader: "mara", team: 1 },
      ],
      disasters: "off",
      bot: "rush",
    });
    expect(local.matchId).toBe("a-b-");
    expect(local.slots.map((s) => [s.controller, s.bot])).toEqual([
      ["human", undefined],
      ["bot", "rush"],
    ]);
  });
});
