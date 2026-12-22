/**
 * FLR2 codec (ADR-0027, ADR-0022): round trip, totality, bounds, and agreement with the Go codec.
 * Rewrite test/vectors/replay-ts.json with `UPDATE_VECTORS=1 pnpm vitest run --project @faultline/protocol`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Command,
  CommandKind,
  crc32,
  decodeReplay,
  descriptorHash,
  encodeReplay,
  MAX_REPLAY_MAP_BYTES,
  type MatchDescriptor,
  PROCEDURAL_MAP_ID,
  ProtocolError,
  type Replay,
  ReplayCodecError,
  ReplayResult,
  simConfigFromDescriptor,
  truncateReplayName,
} from "../src/index.ts";

const FC_OPTS = { numRuns: 300, seed: 20261221 } as const;

const goPath = fileURLToPath(new URL("../../../server/internal/protocol/testdata/replay.json", import.meta.url));
const tsPath = fileURLToPath(new URL("./vectors/replay-ts.json", import.meta.url));

interface Vector {
  name: string;
  hex: string;
  valid: boolean;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => Number.parseInt(h, 16));

function fnv1a(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (const b of bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h;
}

/** True if accepted (and then canonical); false if rejected with the typed error. Anything else throws. */
function accepts(bytes: Uint8Array): boolean {
  let replay: Replay;
  try {
    replay = decodeReplay(bytes);
  } catch (e) {
    if (e instanceof ReplayCodecError) return false;
    throw e;
  }
  expect(hex(encodeReplay(replay))).toBe(hex(bytes));
  return true;
}

/** Replaces the trailing CRC so a mutation reaches the parser. */
function fixCrc(bytes: Uint8Array): Uint8Array {
  const out = bytes.slice();
  if (out.length >= 4) new DataView(out.buffer).setUint32(out.length - 4, crc32(out.subarray(0, out.length - 4)), true);
  return out;
}

const u8 = fc.integer({ min: 0, max: 0xff });
const u16 = fc.integer({ min: 0, max: 0xffff });
const u32 = fc.integer({ min: 0, max: 0xffffffff });
const units = fc.array(u16, { minLength: 1, maxLength: 12 });

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant(CommandKind.Move),
    player: u8,
    flags: u8,
    units,
    x: fc.integer(),
    y: fc.integer(),
  }),
  fc.record({ kind: fc.constant(CommandKind.Attack), player: u8, flags: u8, units, target: u16 }),
  fc.record({ kind: fc.constant(CommandKind.Build), player: u8, hub: u16, socket: u8, buildingType: u8 }),
  fc.record({ kind: fc.constant(CommandKind.Train), player: u8, building: u16, unitType: u8, count: u8 }),
  fc.record({
    kind: fc.constant(CommandKind.Terraform),
    player: u8,
    unit: u16,
    cx: u16,
    cy: u16,
    radius: u8,
    delta: fc.integer({ min: -128, max: 127 }),
  }),
  fc.record({ kind: fc.constant(CommandKind.CastPower), player: u8, slot: u8, cx: u16, cy: u16, cx2: u16, cy2: u16 }),
  fc.record({ kind: fc.constant(CommandKind.Stop), player: u8, units }),
  fc.record({ kind: fc.constant(CommandKind.PlayerControl), player: u8, slot: u8, mode: fc.constantFrom(0, 1) }),
) as fc.Arbitrary<Command>;

const idArb = fc.stringMatching(/^[A-Za-z0-9._:-]{1,16}$/);

const descriptorArb: fc.Arbitrary<MatchDescriptor> = fc.record({
  v: fc.constant(1 as const),
  matchId: idArb,
  versions: fc.record({ sim: u32, protocol: u32, content: u32 }),
  seed: u32,
  mode: fc.constant("coop" as const),
  map: fc.record({ id: idArb, hash: u32 }),
  slots: fc
    .array(fc.record({ team: fc.integer({ min: 0, max: 7 }), leader: idArb, bot: fc.option(idArb) }), {
      minLength: 1,
      maxLength: 8,
    })
    .map((slots) =>
      slots.map(({ team, leader, bot }, slot) =>
        bot === null
          ? { slot, team, leader, controller: "human" as const }
          : { slot, team, leader, controller: "bot" as const, bot },
      ),
    ),
  rules: fc.record({
    disasters: fc.constantFrom("off" as const, "light" as const, "chaos" as const),
    startingSupply: fc.integer({ min: 0, max: 1_000_000 }),
    allowUnitlessTerraform: fc.boolean(),
    fog: fc.boolean(),
  }),
});

const ascending = (ticks: number[]) => [...new Set(ticks)].sort((a, b) => a - b);
const tickArb = fc.oneof(fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 0xfffffffe }));

const replayArb: fc.Arbitrary<Replay> = fc
  .record({
    descriptor: descriptorArb,
    map: fc.option(fc.uint8Array({ minLength: 1, maxLength: 64 })),
    startedAtUnixMs: fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
    names: fc.array(fc.string({ unit: "binary", minLength: 1, maxLength: 24 }), { maxLength: 8 }),
    turnTicks: fc.array(tickArb, { maxLength: 8 }),
    commands: fc.array(fc.array(commandArb, { minLength: 1, maxLength: 5 }), { minLength: 8, maxLength: 8 }),
    checkTicks: fc.array(tickArb, { maxLength: 8 }),
    hashes: fc.array(u32, { minLength: 9, maxLength: 9 }),
    result: fc.integer({ min: 0, max: 8 }),
    winnerTeam: fc.integer({ min: -1, max: 7 }),
  })
  .map((s): Replay => {
    const turns = ascending(s.turnTicks).map((tick, i) => ({ tick, commands: s.commands[i] }));
    const checkpoints = ascending([0, ...s.checkTicks]).map((tick, i) => ({ tick, hash: s.hashes[i] }));
    const endTick = Math.max((turns.at(-1)?.tick ?? -1) + 1, checkpoints[checkpoints.length - 1].tick);
    const last = checkpoints[checkpoints.length - 1];
    const replay: Replay = {
      descriptor: s.descriptor,
      startedAtUnixMs: s.startedAtUnixMs,
      names: s.names
        .map((n, slot) => ({ slot, name: truncateReplayName(n) }))
        .filter((n) => n.slot < s.descriptor.slots.length && n.name !== ""),
      turns,
      checkpoints,
      endTick,
      result: s.result as Replay["result"],
      winnerTeam: s.winnerTeam,
      finalHash: last.tick === endTick ? last.hash : s.hashes[8],
    };
    if (s.map) {
      replay.map = s.map;
      replay.descriptor = { ...s.descriptor, map: { id: s.descriptor.map.id, hash: fnv1a(s.map) } };
    }
    return replay;
  });

function sample(): Replay {
  const map = Uint8Array.from("fmap stand-in", (c) => c.charCodeAt(0));
  return {
    descriptor: {
      v: 1,
      matchId: "m_ts",
      versions: { sim: 6, protocol: 3, content: 0x89abcdef },
      seed: 7,
      mode: "1v1",
      map: { id: "custom", hash: fnv1a(map) },
      slots: [
        { slot: 0, team: 0, leader: "terra", controller: "human" },
        { slot: 1, team: 1, leader: "mara", controller: "bot", bot: "easy" },
      ],
      rules: { disasters: "light", startingSupply: 600, allowUnitlessTerraform: false, fog: false },
    },
    map,
    startedAtUnixMs: 1_797_811_200_000,
    names: [{ slot: 1, name: "Zoë 🌋" }],
    turns: [
      { tick: 0, commands: [{ kind: CommandKind.PlayerControl, player: 0xff, slot: 1, mode: 1 }] },
      {
        tick: 129,
        commands: [
          { kind: CommandKind.Move, player: 0, flags: 2, units: [1, 2], x: -65536, y: 1 },
          { kind: CommandKind.CastPower, player: 1, slot: 3, cx: 1, cy: 2, cx2: 3, cy2: 4 },
        ],
      },
    ],
    checkpoints: [
      { tick: 0, hash: 0x811c9dc5 },
      { tick: 200, hash: 3 },
    ],
    endTick: 201,
    result: ReplayResult.Desync,
    winnerTeam: -1,
    finalHash: 0,
  };
}

/** Deterministic corpus: the sample, every truncation-like edit and seeded byte mutations, each judged by TS. */
function buildVectors(): Vector[] {
  const base = encodeReplay(sample());
  const out: Vector[] = [];
  const add = (name: string, bytes: Uint8Array) => out.push({ name, hex: hex(bytes), valid: accepts(bytes) });
  add("sample", base);
  add(
    "bad_crc",
    base.map((b, i) => (i === base.length - 1 ? b ^ 1 : b)),
  );
  add("trailing", fixCrc(Uint8Array.from([...base, 0])));
  add("short", base.subarray(0, 9));
  let state = 0x2545f491;
  const random = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % n;
  };
  for (let i = 0; i < 200; i++) {
    let bytes = base.slice();
    const at = 4 + random(bytes.length - 8);
    const edit = random(8);
    if (edit === 0) bytes = Uint8Array.from([...bytes.subarray(0, at), ...bytes.subarray(at + 1)]);
    else if (edit === 1) bytes = Uint8Array.from([...bytes.subarray(0, at), random(256), ...bytes.subarray(at)]);
    else if (edit === 2) bytes[at] = 0;
    else if (edit === 3) bytes[at] = 0x80;
    else bytes[at] = (bytes[at] + (edit === 4 ? 1 : edit === 5 ? 255 : random(256))) & 0xff;
    add(`mutation_${i}`, fixCrc(bytes));
  }
  return out;
}

describe("FLR2 codec", () => {
  it("round-trips any valid replay", () => {
    fc.assert(
      fc.property(replayArb, (replay) => {
        const bytes = encodeReplay(replay);
        expect(decodeReplay(bytes)).toEqual(replay);
        expect(accepts(bytes)).toBe(true);
      }),
      FC_OPTS,
    );
  });

  it("is total on arbitrary bytes", () => {
    const header = [0x46, 0x4c, 0x52, 0x32, 2, 0];
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 512 }), (bytes) => {
        accepts(bytes);
        accepts(fixCrc(Uint8Array.from([...header, ...bytes, 0, 0, 0, 0])));
      }),
      FC_OPTS,
    );
  });

  it("is total on mutated valid files", () => {
    fc.assert(
      fc.property(replayArb, fc.nat(), u8, (replay, at, value) => {
        const bytes = encodeReplay(replay);
        bytes[at % bytes.length] = value;
        accepts(fixCrc(bytes));
      }),
      FC_OPTS,
    );
  });

  it("uses the IEEE CRC-32", () => {
    expect(crc32(Uint8Array.from("123456789", (c) => c.charCodeAt(0)))).toBe(0xcbf43926);
  });

  it("drops empty turns", () => {
    const replay = sample();
    const padded = { ...replay, turns: [...replay.turns, { tick: 150, commands: [] }] };
    expect(decodeReplay(encodeReplay(padded))).toEqual(replay);
  });

  it("refuses values the format cannot hold", () => {
    const bad: ((r: Replay) => void)[] = [
      (r) => (r.endTick = 2 ** 32 + 201),
      (r) => (r.winnerTeam = 255),
      (r) => (r.checkpoints = []),
      (r) => (r.turns[1].tick = 0),
      (r) => (r.turns[1].tick = 201),
      (r) => (r.turns[0].commands[0].player = 256),
      (r) => (r.names[0].name = "x".repeat(25)),
      (r) => (r.names[0].name = "\ud800"),
      (r) => (r.startedAtUnixMs = 1.5),
      (r) => (r.map = new Uint8Array(MAX_REPLAY_MAP_BYTES + 1)),
      (r) => (r.map = Uint8Array.of(1)),
      (r) => (r.turns[0].commands = Array(256).fill(r.turns[0].commands[0])),
    ];
    for (const mutate of bad) {
      const replay = sample();
      mutate(replay);
      expect(() => encodeReplay(replay), mutate.toString()).toThrow(ProtocolError);
    }
  });

  it("truncates names on a code point boundary", () => {
    expect(truncateReplayName("🌋".repeat(7))).toBe("🌋".repeat(6));
  });
});

describe("FLR2 cross-language vectors", () => {
  it("reads the Go vectors and re-encodes them identically", () => {
    const { vectors } = JSON.parse(readFileSync(goPath, "utf8")) as { vectors: Vector[] };
    expect(vectors.length).toBeGreaterThan(0);
    for (const v of vectors) expect(accepts(fromHex(v.hex)), v.name).toBe(true);
  });

  it("matches the checked-in TS vectors that Go reads", () => {
    const vectors = buildVectors();
    const note = "Generated by packages/protocol/test/replay.test.ts (UPDATE_VECTORS=1). Read by the Go tests.";
    if (process.env.UPDATE_VECTORS) {
      const lines = vectors.map((v) => `    ${JSON.stringify(v)}`).join(",\n");
      writeFileSync(tsPath, `{\n  "note": ${JSON.stringify(note)},\n  "vectors": [\n${lines}\n  ]\n}\n`);
    }
    expect((JSON.parse(readFileSync(tsPath, "utf8")) as { vectors: Vector[] }).vectors).toEqual(vectors);
    expect(vectors.filter((v) => v.valid).length).toBeGreaterThan(10);
    expect(vectors.filter((v) => !v.valid).length).toBeGreaterThan(100);
  });
});

describe("simConfigFromDescriptor", () => {
  const { descriptor } = sample();

  it("maps every setup field", () => {
    const map = { sim: { width: 160 }, biome: "crystal-marsh" };
    expect(simConfigFromDescriptor(descriptor, map)).toEqual({
      seed: 7,
      mode: "1v1",
      players: [
        { leader: "terra", team: 0 },
        { leader: "mara", team: 1 },
      ],
      startingSupply: 600,
      allowUnitlessTerraform: false,
      fog: false,
      disasters: "light",
      map: map.sim,
      biome: "crystal-marsh",
    });
    expect(descriptorHash(descriptor)).toBeGreaterThan(0);
  });

  it("never falls back to a procedural map", () => {
    expect(() => simConfigFromDescriptor(descriptor, null)).toThrow(ProtocolError);
    const procedural = { ...descriptor, map: { id: PROCEDURAL_MAP_ID, hash: 0 } };
    expect(simConfigFromDescriptor(procedural, null)).toMatchObject({ width: 128, height: 128 });
  });
});
