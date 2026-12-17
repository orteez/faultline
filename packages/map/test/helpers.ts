import { createMap, type FaultlineMap, generateMap, type MapMeta } from "../src/index.ts";

export function testMeta(over: Partial<MapMeta> = {}): MapMeta {
  return {
    id: "test-map",
    name: "Test map",
    author: "tests",
    description: "",
    biome: "canyon",
    players: 2,
    teams: 2,
    symmetry: "none",
    disasterPool: ["flash_flood"],
    tags: [],
    ...over,
  };
}

export function flatMap(width = 64, height = 64, over: Partial<MapMeta> = {}): FaultlineMap {
  return createMap(testMeta(over), width, height);
}

/** A small valid generated 1v1 map (cached per call site is not needed: generation is ~10 ms). */
export function smallMap(seed = 5): FaultlineMap {
  return generateMap({ seed, width: 128, height: 128, biome: "canyon", players: 2, symmetry: "mirror-x" });
}

export function errorCodes(issues: readonly { severity: string; code: string }[]): string[] {
  return [...new Set(issues.filter((i) => i.severity === "error").map((i) => i.code))].sort();
}
