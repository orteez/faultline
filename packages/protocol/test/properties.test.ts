import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type BinaryMessage,
  type Command,
  CommandKind,
  commandSize,
  decodeCommand,
  decodeMessage,
  encodeCommand,
  encodeMessage,
  FLAG_QUEUE,
  MAX_COMMAND_BODY_BYTES,
  MAX_UNITS_PER_COMMAND,
  MsgType,
  ProtocolError,
  parseHandshake,
} from "../src/index.ts";

const FC_OPTS = { numRuns: 400, seed: 20261216 } as const;

const u8 = fc.integer({ min: 0, max: 0xff });
const u16 = fc.integer({ min: 0, max: 0xffff });
const u32 = fc.integer({ min: 0, max: 0xffffffff });
const i8 = fc.integer({ min: -128, max: 127 });
const i32 = fc.integer({ min: -0x80000000, max: 0x7fffffff });
const player = fc.integer({ min: 0, max: 254 });
const flags = fc.integer({ min: 0, max: FLAG_QUEUE });

// Unit counts respect MAX_COMMAND_BODY_BYTES (512):
// Move body is 10 + 2*n (max 251), Attack body is 4 + 2*n (max 254), Stop body is 1 + 2*n (max 255).
const moveArb: fc.Arbitrary<Command> = fc.record({
  kind: fc.constant(CommandKind.Move),
  player,
  flags,
  units: fc.array(u16, { minLength: 1, maxLength: 251 }),
  x: i32,
  y: i32,
});

const attackArb: fc.Arbitrary<Command> = fc.record({
  kind: fc.constant(CommandKind.Attack),
  player,
  flags,
  units: fc.array(u16, { minLength: 1, maxLength: 254 }),
  target: u16,
});

const buildArb: fc.Arbitrary<Command> = fc.record({
  kind: fc.constant(CommandKind.Build),
  player,
  hub: u16,
  socket: u8,
  buildingType: u8,
});

const trainArb: fc.Arbitrary<Command> = fc.record({
  kind: fc.constant(CommandKind.Train),
  player,
  building: u16,
  unitType: u8,
  count: u8,
});

const terraformArb: fc.Arbitrary<Command> = fc.record({
  kind: fc.constant(CommandKind.Terraform),
  player,
  unit: u16,
  cx: u16,
  cy: u16,
  radius: u8,
  delta: i8,
});

const castPowerArb: fc.Arbitrary<Command> = fc.record({
  kind: fc.constant(CommandKind.CastPower),
  player,
  slot: fc.integer({ min: 0, max: 3 }),
  cx: u16,
  cy: u16,
  cx2: u16,
  cy2: u16,
});

const stopArb: fc.Arbitrary<Command> = fc.record({
  kind: fc.constant(CommandKind.Stop),
  player,
  units: fc.array(u16, { minLength: 1, maxLength: MAX_UNITS_PER_COMMAND }),
});

const playerControlArb: fc.Arbitrary<Command> = fc.record({
  kind: fc.constant(CommandKind.PlayerControl),
  player: u8,
  slot: fc.integer({ min: 0, max: 7 }),
  mode: fc.constantFrom(0 as const, 1 as const),
});

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  moveArb,
  attackArb,
  buildArb,
  trainArb,
  terraformArb,
  castPowerArb,
  stopArb,
  playerControlArb,
);

const messageArb: fc.Arbitrary<BinaryMessage> = fc.oneof(
  fc.record({
    type: fc.constant(MsgType.Turn),
    tick: u32,
    commands: fc.array(commandArb, { minLength: 0, maxLength: 12 }),
  }),
  fc.record({
    type: fc.constant(MsgType.Submit),
    targetTick: u32,
    commands: fc.array(commandArb, { minLength: 0, maxLength: 12 }),
  }),
  fc.record({
    type: fc.constant(MsgType.Hash),
    tick: u32,
    hash: u32,
  }),
  fc.record({
    type: fc.constantFrom(MsgType.Ping, MsgType.Pong),
    nonce: u32,
  }),
);

function assertCommandBounds(cmd: Command): void {
  expect(commandSize(cmd) - 4).toBeLessThanOrEqual(MAX_COMMAND_BODY_BYTES);
  if ("units" in cmd) {
    expect(cmd.units.length).toBeGreaterThanOrEqual(1);
    expect(cmd.units.length).toBeLessThanOrEqual(MAX_UNITS_PER_COMMAND);
  }
}

describe("protocol properties (ADR-0022)", () => {
  it("round-trips every CommandKind through encodeCommand / decodeCommand", () => {
    fc.assert(
      fc.property(commandArb, (cmd) => {
        const bytes = encodeCommand(cmd);
        expect(bytes.byteLength).toBe(commandSize(cmd));
        const decoded = decodeCommand(bytes);
        expect(decoded).toEqual(cmd);
        assertCommandBounds(decoded);
      }),
      FC_OPTS,
    );
  });

  it("round-trips every BinaryMessage variant through encodeMessage / decodeMessage", () => {
    fc.assert(
      fc.property(messageArb, (msg) => {
        const bytes = encodeMessage(msg);
        const decoded = decodeMessage(bytes);
        expect(decoded).toEqual(msg);
        if (decoded.type === MsgType.Turn || decoded.type === MsgType.Submit) {
          const maxPossible = Math.floor((bytes.byteLength - 7) / 4);
          expect(decoded.commands.length).toBeLessThanOrEqual(maxPossible);
        }
      }),
      FC_OPTS,
    );
  });

  it("decodeCommand is total on arbitrary bytes (0..1024)", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 1024 }), (bytes) => {
        try {
          const cmd = decodeCommand(bytes);
          assertCommandBounds(cmd);
        } catch (err) {
          expect(err).toBeInstanceOf(ProtocolError);
        }
      }),
      FC_OPTS,
    );
  });

  it("decodeMessage is total on arbitrary bytes (0..1024)", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 1024 }), (bytes) => {
        try {
          const msg = decodeMessage(bytes);
          if (msg.type === MsgType.Turn || msg.type === MsgType.Submit) {
            const maxPossible = Math.floor((bytes.byteLength - 7) / 4);
            expect(msg.commands.length).toBeLessThanOrEqual(maxPossible);
            for (const cmd of msg.commands) assertCommandBounds(cmd);
          }
        } catch (err) {
          expect(err).toBeInstanceOf(ProtocolError);
        }
      }),
      FC_OPTS,
    );
  });

  it("parseHandshake is total on arbitrary strings", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 512 }), fc.json({ maxDepth: 4 })), (text) => {
        try {
          const msg = parseHandshake(text);
          expect(["hello", "welcome", "reject"]).toContain(msg.type);
        } catch (err) {
          expect(err).toBeInstanceOf(ProtocolError);
        }
      }),
      FC_OPTS,
    );
  });
});
