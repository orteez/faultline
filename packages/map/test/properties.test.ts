import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Biome,
  CellFlag,
  createMap,
  type DisasterId,
  decodeMap,
  encodeMap,
  type FaultlineMap,
  generateMap,
  MAP_MAX_HEIGHT,
  MapFormatError,
  type MapMeta,
  type MapObject,
  mapFromJSON,
  mapToJSON,
  type PropKind,
  rleDecode,
  rleDecodeRows,
  rleEncode,
  rleEncodeRows,
  SAVED_FLAG_MASK,
  type Symmetry,
  symmetryRequiresSquare,
  TerrainType,
} from "../src/index.ts";

// The nightly workflow raises FC_NUM_RUNS and varies FC_SEED (ADR-0022); PR runs stay fixed and reproducible.
const FC_OPTS = {
  numRuns: Number(process.env.FC_NUM_RUNS || 300),
  seed: Number(process.env.FC_SEED || 20261216),
};
// The generated-map property costs ~8 ms per run unloaded (generation plus two codecs), so the default
// 5 s timeout is too tight when other test files compete for the CPU. Scales with numRuns.
const PROPERTY_TIMEOUT_MS = Math.ceil(FC_OPTS.numRuns / 300) * 30_000;

const BIOMES: readonly Biome[] = ["canyon", "crystal-marsh", "snow-ridge", "overgrown-city"];
const DISASTERS: readonly DisasterId[] = ["flash_flood", "earthquake", "volcano", "meteor_shower", "storm"];
const PROPS: readonly PropKind[] = ["rock", "tree", "bridge", "ruin", "wall", "crystal_rock"];
const SYMMETRIES: readonly Symmetry[] = ["none", "mirror-x", "mirror-y", "mirror-diag", "rot-180", "rot-90"];
const TERRAIN_VALUES = Object.values(TerrainType);

const mapSizeArb = fc.constantFrom(64, 80, 96);
const biomeArb = fc.constantFrom(...BIOMES);
const symmetryArb = fc.constantFrom(...SYMMETRIES);

const symAndPlayersArb = fc
  .tuple(symmetryArb, fc.constantFrom(2 as const, 4 as const, 6 as const))
  .map(([symmetry, players]): { symmetry: Symmetry; players: 2 | 4 | 6 } => ({
    symmetry,
    // generateMap does not support 6 players with rot-90 symmetry.
    players: symmetry === "rot-90" && players === 6 ? 4 : players,
  }));

const cellPosArb = (width: number, height: number) =>
  fc.record({
    x: fc.integer({ min: 0, max: width - 1 }),
    y: fc.integer({ min: 0, max: height - 1 }),
  });

const mapObjectArb = (width: number, height: number): fc.Arbitrary<MapObject> => {
  const pos = cellPosArb(width, height);
  const id = fc.string({ minLength: 1, maxLength: 12 });
  return fc.oneof(
    fc.record({
      kind: fc.constant("startHub" as const),
      id,
      pos,
      slot: fc.integer({ min: 0, max: 5 }),
      team: fc.integer({ min: 0, max: 1 }),
    }),
    fc.record({
      kind: fc.constant("expansionPad" as const),
      id,
      pos,
    }),
    fc.record({
      kind: fc.constant("resourceNode" as const),
      id,
      pos,
      supply: fc.integer({ min: 0, max: 10000 }),
    }),
    fc.record({
      kind: fc.constant("controlPoint" as const),
      id,
      pos,
      radius: fc.integer({ min: 1, max: 16 }),
    }),
    fc
      .record({
        kind: fc.constant("prop" as const),
        id,
        pos,
        prop: fc.constantFrom(...PROPS),
        hp: fc.integer({ min: 1, max: 5000 }),
        dropsSupply: fc.option(fc.integer({ min: 1, max: 500 }), { nil: undefined }),
        rotation: fc.option(fc.constantFrom(0 as const, 1 as const, 2 as const, 3 as const), { nil: undefined }),
      })
      .map((o) => {
        const out: MapObject = { kind: o.kind, id: o.id, pos: o.pos, prop: o.prop, hp: o.hp };
        if (o.dropsSupply !== undefined) out.dropsSupply = o.dropsSupply;
        if (o.rotation !== undefined) out.rotation = o.rotation;
        return out;
      }),
    fc.record({
      kind: fc.constant("disasterZone" as const),
      id,
      pos,
      radius: fc.integer({ min: 1, max: 20 }),
      disasters: fc.array(fc.constantFrom(...DISASTERS), { minLength: 0, maxLength: 3 }),
    }),
  );
};

const cellPatchArb = (size: number, maxVal: number) =>
  fc.array(
    fc.record({
      start: fc.integer({ min: 0, max: size - 1 }),
      len: fc.integer({ min: 1, max: 300 }),
      val: fc.integer({ min: 0, max: maxVal }),
    }),
    { maxLength: 64 },
  );

function applyPatches(
  grid: Uint8Array,
  patches: readonly { start: number; len: number; val: number }[],
  mapVal: (v: number) => number,
): void {
  for (const p of patches) {
    grid.fill(mapVal(p.val), p.start, Math.min(grid.length, p.start + p.len));
  }
}

const createdMapArb: fc.Arbitrary<FaultlineMap> = fc
  .record({
    width: mapSizeArb,
    height: mapSizeArb,
    biome: biomeArb,
    players: fc.constantFrom(2 as const, 4 as const, 6 as const),
    symmetry: symmetryArb,
    seed: fc.integer({ min: 0, max: 0xffffffff }),
  })
  .chain(({ width, height, biome, players, symmetry, seed }) =>
    fc
      .record({
        meta: fc.record({
          id: fc.constant(`prop-${seed}`),
          name: fc.string({ maxLength: 24 }),
          author: fc.string({ maxLength: 16 }),
          description: fc.string({ maxLength: 40 }),
          biome: fc.constant(biome),
          players: fc.constant(players),
          teams: fc.constant(2),
          symmetry: fc.constant(symmetry),
          disasterPool: fc.array(fc.constantFrom(...DISASTERS), { maxLength: 3 }),
          tags: fc.array(fc.string({ maxLength: 10 }), { maxLength: 3 }),
        }) as fc.Arbitrary<MapMeta>,
        heightPatches: cellPatchArb(width * height, MAP_MAX_HEIGHT),
        terrainPatches: cellPatchArb(width * height, TERRAIN_VALUES.length - 1),
        flagPatches: cellPatchArb(width * height, CellFlag.Bedrock | CellFlag.Ramp | CellFlag.Footprint),
        objects: fc.array(mapObjectArb(width, height), { maxLength: 8 }),
      })
      .map(({ meta, heightPatches, terrainPatches, flagPatches, objects }) => {
        const m = createMap(meta, width, height);
        applyPatches(m.heights, heightPatches, (v) => v);
        applyPatches(m.terrain, terrainPatches, (v) => TERRAIN_VALUES[v] ?? TerrainType.Grass);
        applyPatches(m.flags, flagPatches, (v) => v & (CellFlag.Bedrock | CellFlag.Ramp | CellFlag.Footprint));
        m.objects = objects;
        return m;
      }),
  );

const generateOptsArb = fc
  .record({
    seed: fc.integer({ min: 0, max: 0xffffffff }),
    width: mapSizeArb,
    height: mapSizeArb,
    biome: biomeArb,
    sp: symAndPlayersArb,
    roughness: fc.integer({ min: 0, max: 100 }),
    water: fc.integer({ min: 0, max: 100 }),
  })
  .map(({ seed, width, height, biome, sp, roughness, water }) => ({
    seed,
    width,
    height: symmetryRequiresSquare(sp.symmetry) ? width : height,
    biome,
    players: sp.players,
    symmetry: sp.symmetry,
    roughness,
    water,
  }));

/** Byte equality. `toEqual` walks typed arrays element by element, which dominates these properties. */
function assertBytes(actual: Uint8Array, expected: Uint8Array): void {
  // On mismatch, fall through to toEqual for a readable diff.
  if (Buffer.compare(actual, expected) !== 0) expect(actual).toEqual(expected);
}

function assertMapEquals(actual: FaultlineMap, expected: FaultlineMap): void {
  const expectedFlags = expected.flags.map((f) => f & SAVED_FLAG_MASK);
  expect(actual.format).toBe(expected.format);
  expect(actual.width).toBe(expected.width);
  expect(actual.height).toBe(expected.height);
  assertBytes(actual.heights, expected.heights);
  assertBytes(actual.terrain, expected.terrain);
  assertBytes(actual.flags, expectedFlags);
  expect(actual.meta).toEqual(expected.meta);
  expect(actual.objects).toEqual(expected.objects);
}

describe("map codec properties (ADR-0022)", () => {
  it(
    "round-trips binary .fmap and JSON codecs on created maps (preserving grids, flags, and objects)",
    () => {
      fc.assert(
        fc.property(createdMapArb, (m) => {
          const bytes = encodeMap(m);
          const fromBin = decodeMap(bytes);
          assertMapEquals(fromBin, m);
          assertBytes(encodeMap(fromBin), bytes);

          const json = mapToJSON(m);
          const fromJson = mapFromJSON(json);
          assertMapEquals(fromJson, m);
          expect(mapToJSON(fromJson)).toBe(json);
          assertBytes(encodeMap(fromJson), bytes);
        }),
        FC_OPTS,
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "round-trips binary .fmap and JSON codecs on generated maps across biomes and symmetries",
    () => {
      fc.assert(
        fc.property(generateOptsArb, (opts) => {
          const m = generateMap(opts);
          const bytes = encodeMap(m);
          const fromBin = decodeMap(bytes);
          assertMapEquals(fromBin, m);
          assertBytes(encodeMap(fromBin), bytes);

          const json = mapToJSON(m);
          const fromJson = mapFromJSON(json);
          assertMapEquals(fromJson, m);
          assertBytes(encodeMap(fromJson), bytes);
        }),
        FC_OPTS,
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "round-trips RLE binary and row encodings",
    () => {
      fc.assert(
        fc.property(fc.uint8Array({ minLength: 0, maxLength: 512 }), (data) => {
          expect(rleDecode(rleEncode(data), data.length)).toEqual(data);
        }),
        FC_OPTS,
      );

      fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 32 }),
          fc.integer({ min: 1, max: 32 }),
          fc.uint8Array({ minLength: 1024, maxLength: 1024 }),
          (w, h, pool) => {
            const data = pool.subarray(0, w * h);
            expect(rleDecodeRows(rleEncodeRows(data, w, h), w, h)).toEqual(data);
          },
        ),
        FC_OPTS,
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "decodeMap is total on arbitrary bytes (0..2048)",
    () => {
      fc.assert(
        fc.property(fc.uint8Array({ minLength: 0, maxLength: 2048 }), (bytes) => {
          try {
            const m = decodeMap(bytes);
            expect(m.heights.length).toBe(m.width * m.height);
            expect(m.terrain.length).toBe(m.width * m.height);
            expect(m.flags.length).toBe(m.width * m.height);
          } catch (err) {
            expect(err).toBeInstanceOf(MapFormatError);
          }
        }),
        FC_OPTS,
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "rleDecode is total on arbitrary bytes (0..2048) with bounded expectedLength",
    () => {
      fc.assert(
        fc.property(
          fc.uint8Array({ minLength: 0, maxLength: 2048 }),
          fc.integer({ min: 0, max: 2048 }),
          (bytes, expectedLength) => {
            try {
              const out = rleDecode(bytes, expectedLength);
              expect(out.length).toBe(expectedLength);
            } catch (err) {
              expect(err).toBeInstanceOf(RangeError);
            }
          },
        ),
        FC_OPTS,
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "mapFromJSON is total on arbitrary strings without hangs or OOM",
    () => {
      fc.assert(
        fc.property(fc.oneof(fc.string({ maxLength: 2048 }), fc.json({ maxDepth: 4 })), (input) => {
          try {
            const m = mapFromJSON(input);
            expect(m.heights.length).toBe(m.width * m.height);
          } catch (err) {
            expect(err).toBeInstanceOf(MapFormatError);
          }
        }),
        FC_OPTS,
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
