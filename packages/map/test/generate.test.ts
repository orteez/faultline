import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BIOMES,
  decodeMap,
  encodeMap,
  fairness,
  generateMap,
  type MapObject,
  mapFromJSON,
  mapHash,
  mapHashHex,
  RANKED_FAIRNESS,
  STARTER_MAPS,
  SYMMETRIES,
  symmetryOrder,
  validateMap,
} from "../src/index.ts";
import { errorCodes } from "./helpers.ts";

const mapsDir = new URL("../../../maps/", import.meta.url);

describe("generateMap", () => {
  it("is deterministic per seed and differs across seeds", () => {
    const opts = {
      seed: 42,
      width: 128,
      height: 128,
      biome: "crystal-marsh",
      players: 2,
      symmetry: "rot-180",
    } as const;
    const a = generateMap(opts);
    const b = generateMap(opts);
    expect(encodeMap(a)).toEqual(encodeMap(b));
    expect(mapHash(generateMap({ ...opts, seed: 43 }))).not.toBe(mapHash(a));
  });

  for (const biome of BIOMES) {
    it(`${biome}: every supported symmetry × player count validates with zero errors`, () => {
      for (const symmetry of SYMMETRIES) {
        for (const players of [2, 4, 6] as const) {
          if (symmetry === "rot-90" && players === 6) continue;
          const square = symmetry === "mirror-diag" || symmetry === "rot-90";
          const m = generateMap({ seed: 11, width: square ? 128 : 160, height: 128, biome, players, symmetry });
          expect(m.meta.symmetry).toBe(symmetry);
          expect(m.meta.players).toBe(players);
          expect({ symmetry, players, errors: errorCodes(validateMap(m)) }).toEqual({ symmetry, players, errors: [] });
          expect(fairness(m).score).toBeGreaterThanOrEqual(RANKED_FAIRNESS);
        }
      }
    });
  }

  it("rejects impossible layouts", () => {
    expect(() =>
      generateMap({ seed: 1, width: 128, height: 128, biome: "canyon", players: 6, symmetry: "rot-90" }),
    ).toThrow(RangeError);
    expect(() =>
      generateMap({ seed: 1, width: 100, height: 128, biome: "canyon", players: 2, symmetry: "mirror-x" }),
    ).toThrow(RangeError);
  });

  it("applies meta overrides", () => {
    const m = generateMap({
      seed: 3,
      width: 128,
      height: 128,
      biome: "snow-ridge",
      players: 2,
      symmetry: "mirror-y",
      meta: { id: "my-map", name: "Mine", tags: ["blitz"] },
    });
    expect(m.meta.id).toBe("my-map");
    expect(m.meta.name).toBe("Mine");
    expect(m.meta.tags).toEqual(["blitz"]);
  });
});

describe("starter maps", () => {
  const index = JSON.parse(readFileSync(new URL("index.json", mapsDir), "utf8")) as {
    maps: { id: string; name: string; players: number; file: string; hash: string }[];
  };

  it("index.json lists every preset", () => {
    expect(index.maps.map((e) => e.id)).toEqual(STARTER_MAPS.map((p) => p.meta.id));
  });

  for (const preset of STARTER_MAPS) {
    it(`${preset.meta.id}: zero errors, fairness ≥ 0.95, shipped files match the preset`, () => {
      const m = generateMap(preset);
      expect(errorCodes(validateMap(m))).toEqual([]);
      expect(fairness(m).score).toBeGreaterThanOrEqual(RANKED_FAIRNESS);
      expect(m.objects.filter((o: MapObject) => o.kind === "controlPoint").length).toBe(5);
      const entry = index.maps.find((e) => e.id === preset.meta.id);
      expect(entry?.hash).toBe(mapHashHex(m));
      expect(entry?.players).toBe(preset.players);
      const bytes = new Uint8Array(readFileSync(new URL(`${preset.meta.id}.fmap`, mapsDir)));
      expect(bytes).toEqual(encodeMap(m));
      expect(mapHashHex(decodeMap(bytes))).toBe(entry?.hash);
      const json = mapFromJSON(readFileSync(new URL(`${preset.meta.id}.json`, mapsDir), "utf8"));
      expect(mapHashHex(json)).toBe(entry?.hash);
      const png = readFileSync(new URL(`previews/${preset.meta.id}.png`, mapsDir));
      expect([...png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
    });
  }

  it("match the brief: sizes, players, symmetry and disaster pools", () => {
    const want: Record<string, [number, number, number, string[]]> = {
      "sunlit-canyon": [128, 128, 2, ["flash_flood", "earthquake"]],
      "crystal-marsh": [160, 128, 2, ["flash_flood", "meteor_shower", "storm"]],
      "snow-ridge": [192, 192, 4, []],
      "overgrown-city": [256, 192, 6, ["earthquake", "meteor_shower"]],
    };
    for (const p of STARTER_MAPS) {
      const [w, h, players, pool] = want[p.meta.id];
      expect([p.width, p.height, p.players]).toEqual([w, h, players]);
      for (const d of pool) expect(p.meta.disasterPool).toContain(d);
      expect(symmetryOrder(p.symmetry)).toBe(2);
    }
    expect(STARTER_MAPS.find((p) => p.meta.id === "crystal-marsh")?.symmetry).toBe("rot-180");
    expect(STARTER_MAPS.find((p) => p.meta.id === "snow-ridge")?.symmetry).toBe("rot-180");
    expect(STARTER_MAPS.find((p) => p.meta.id === "overgrown-city")?.symmetry).toBe("mirror-x");
  });
});
