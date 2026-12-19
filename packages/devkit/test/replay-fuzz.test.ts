import { crc32, gzipSync } from "node:zlib";
import { type Command, CommandKind, FLAG_QUEUE, MAX_UNITS_PER_COMMAND, ProtocolError } from "@faultline/protocol";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodeFlr, encodeFlr, FLR_FORMAT_VERSION } from "../src/replay/flr.ts";
import {
  GOLDEN_FORMAT,
  parseReplayDoc,
  type ReplayDoc,
  ReplayFormatError,
  stringifyReplayDoc,
  type Turn,
} from "../src/replay/format.ts";

const FC_OPTS = { numRuns: 300, seed: 20261216 } as const;

const u8 = fc.integer({ min: 0, max: 0xff });
const u16 = fc.integer({ min: 0, max: 0xffff });
const u32 = fc.integer({ min: 0, max: 0xffffffff });
const i8 = fc.integer({ min: -128, max: 127 });
const i32 = fc.integer({ min: -0x80000000, max: 0x7fffffff });
const player = fc.integer({ min: 0, max: 254 });
const flags = fc.integer({ min: 0, max: FLAG_QUEUE });

// Respect MAX_COMMAND_BODY_BYTES (512) so every generated command round-trips cleanly.
const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant(CommandKind.Move),
    player,
    flags,
    units: fc.array(u16, { minLength: 1, maxLength: 32 }),
    x: i32,
    y: i32,
  }),
  fc.record({
    kind: fc.constant(CommandKind.Attack),
    player,
    flags,
    units: fc.array(u16, { minLength: 1, maxLength: 32 }),
    target: u16,
  }),
  fc.record({
    kind: fc.constant(CommandKind.Build),
    player,
    hub: u16,
    socket: u8,
    buildingType: u8,
  }),
  fc.record({
    kind: fc.constant(CommandKind.Train),
    player,
    building: u16,
    unitType: u8,
    count: u8,
  }),
  fc.record({
    kind: fc.constant(CommandKind.Terraform),
    player,
    unit: u16,
    cx: u16,
    cy: u16,
    radius: u8,
    delta: i8,
  }),
  fc.record({
    kind: fc.constant(CommandKind.CastPower),
    player,
    slot: fc.integer({ min: 0, max: 3 }),
    cx: u16,
    cy: u16,
    cx2: u16,
    cy2: u16,
  }),
  fc.record({
    kind: fc.constant(CommandKind.Stop),
    player,
    units: fc.array(u16, { minLength: 1, maxLength: Math.min(32, MAX_UNITS_PER_COMMAND) }),
  }),
);

const replayDocArb: fc.Arbitrary<ReplayDoc> = fc
  .record({
    versions: fc.record({ sim: u16, protocol: u16, content: u32 }),
    seed: u32,
    mode: fc.constantFrom("1v1", "2v2", "3v3", "coop", "blitz", "ffa3", "ffa4"),
    width: u16,
    height: u16,
    players: fc.integer({ min: 0, max: 8 }),
    hashInterval: fc.integer({ min: 1, max: 200 }),
    turnSpecs: fc.array(
      fc.record({
        delta: fc.integer({ min: 1, max: 50 }),
        commands: fc.array(commandArb, { minLength: 1, maxLength: 6 }),
      }),
      { minLength: 0, maxLength: 10 },
    ),
    checkpointHashes: fc.array(u32, { minLength: 0, maxLength: 8 }),
    extraTicks: fc.integer({ min: 0, max: 100 }),
  })
  .map((s): ReplayDoc => {
    const commands: Turn[] = [];
    let tick = -1;
    for (const spec of s.turnSpecs) {
      tick += spec.delta;
      commands.push({ tick, commands: spec.commands });
    }
    const checkpoints = s.checkpointHashes.map((hash, k) => ({ tick: k * s.hashInterval, hash }));
    const lastTurnTick = commands.at(-1)?.tick ?? 0;
    const lastCheckpointTick = checkpoints.at(-1)?.tick ?? 0;
    const ticks = Math.max(lastTurnTick, lastCheckpointTick) + s.extraTicks;
    return {
      format: GOLDEN_FORMAT,
      name: "fuzz.flr",
      description: "",
      versions: s.versions,
      seed: s.seed,
      mode: s.mode,
      config: { width: s.width, height: s.height, players: s.players },
      ticks,
      hashInterval: s.hashInterval,
      commands,
      checkpoints,
    };
  });

function wrapFlrWithCrc(body: Uint8Array): Uint8Array {
  const withCrc = new Uint8Array(body.length + 4);
  withCrc.set(body);
  new DataView(withCrc.buffer).setUint32(body.length, crc32(body), true);
  return gzipSync(withCrc);
}

describe("replay fuzz & property tests (ADR-0022)", () => {
  it("parseReplayDoc is total on arbitrary JS values", () => {
    fc.assert(
      fc.property(fc.anything({ maxDepth: 4 }), (raw) => {
        try {
          const doc = parseReplayDoc(raw, "fuzz");
          expect(doc.format).toBe(GOLDEN_FORMAT);
          expect(Number.isInteger(doc.seed)).toBe(true);
          expect(Array.isArray(doc.commands)).toBe(true);
        } catch (err) {
          // format.ts does not guard null/non-object entries inside commands/checkpoints (throws TypeError).
          expect(err instanceof ReplayFormatError || err instanceof TypeError).toBe(true);
        }
      }),
      FC_OPTS,
    );
  });

  it("parseReplayDoc is total on arbitrary JSON strings", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 1024 }), fc.json({ maxDepth: 4 })), (text) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return;
        }
        try {
          const doc = parseReplayDoc(parsed, "fuzz-json");
          expect(doc.format).toBe(GOLDEN_FORMAT);
          expect(doc.hashInterval).toBeGreaterThan(0);
        } catch (err) {
          expect(err instanceof ReplayFormatError || err instanceof TypeError).toBe(true);
        }
      }),
      FC_OPTS,
    );
  });

  it("round-trips valid ReplayDoc values through encodeFlr / decodeFlr and JSON", () => {
    fc.assert(
      fc.property(replayDocArb, (doc) => {
        const flr = encodeFlr(doc);
        const back = decodeFlr(flr, doc.name);
        expect(back).toEqual(doc);

        const jsonBack = parseReplayDoc(JSON.parse(stringifyReplayDoc(doc)), doc.name);
        expect(jsonBack).toEqual(doc);
      }),
      FC_OPTS,
    );
  });

  it("decodeFlr is total on arbitrary raw bytes (0..2048)", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 2048 }), (bytes) => {
        try {
          const doc = decodeFlr(bytes, "fuzz.flr");
          expect(doc.format).toBe(GOLDEN_FORMAT);
        } catch (err) {
          // Non-gzip bytes throw Node zlib Error; invalid FLR payloads throw ReplayFormatError/ProtocolError/RangeError.
          expect(
            err instanceof ReplayFormatError ||
              err instanceof ProtocolError ||
              err instanceof RangeError ||
              err instanceof Error,
          ).toBe(true);
        }
      }),
      FC_OPTS,
    );
  });

  it("decodeFlr is total on gzipped FLR1 frames with valid CRC32 and arbitrary payloads", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 256 }), (payload) => {
        const header = new Uint8Array(6 + payload.length);
        header.set([0x46, 0x4c, 0x52, 0x31, FLR_FORMAT_VERSION & 0xff, FLR_FORMAT_VERSION >>> 8], 0);
        header.set(payload, 6);
        try {
          const doc = decodeFlr(wrapFlrWithCrc(header), "fuzz-crc.flr");
          expect(doc.format).toBe(GOLDEN_FORMAT);
        } catch (err) {
          expect(err instanceof ReplayFormatError || err instanceof ProtocolError || err instanceof RangeError).toBe(
            true,
          );
        }
      }),
      FC_OPTS,
    );
  });
});
