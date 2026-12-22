import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type BinaryMessage,
  type Command,
  CommandKind,
  commandSize,
  decodeCommand,
  decodeMessage,
  descriptorHash,
  encodeCommand,
  encodeDescriptor,
  encodeMessage,
  FLAG_QUEUE,
  MATCH_END_REASONS,
  MATCH_RESULT_REASONS,
  MAX_COMMAND_BODY_BYTES,
  MAX_UNITS_PER_COMMAND,
  type MatchDescriptor,
  MsgType,
  ProtocolError,
  parseControlMessage,
  parseDescriptor,
  parseHandshake,
  validateDescriptor,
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

const idArb = fc.stringMatching(/^[A-Za-z0-9._:-]{1,64}$/);

const descriptorArb: fc.Arbitrary<MatchDescriptor> = fc
  .record({
    matchId: idArb,
    versions: fc.record({ sim: u32, protocol: u32, content: u32 }),
    seed: u32,
    map: fc.record({ id: idArb, hash: u32 }),
    slots: fc.array(
      fc.record({ team: fc.integer({ min: 0, max: 7 }), leader: idArb, bot: fc.option(idArb, { nil: undefined }) }),
      { minLength: 1, maxLength: 8 },
    ),
    rules: fc.record({
      disasters: fc.constantFrom("off" as const, "light" as const, "chaos" as const),
      startingSupply: fc.integer({ min: 0, max: 1_000_000 }),
      allowUnitlessTerraform: fc.boolean(),
      fog: fc.boolean(),
    }),
  })
  .map((d) => ({
    ...d,
    v: 1 as const,
    mode: "coop" as const,
    slots: d.slots.map(({ team, leader, bot }, slot) =>
      bot === undefined
        ? { slot, team, leader, controller: "human" as const }
        : { slot, team, leader, controller: "bot" as const, bot },
    ),
  }));

/** `parse` either returns or throws ProtocolError. */
function total(parse: () => unknown): void {
  try {
    parse();
  } catch (err) {
    expect(err).toBeInstanceOf(ProtocolError);
  }
}

const jsonish = fc.oneof(fc.string({ maxLength: 512 }), fc.json({ maxDepth: 4 }));

describe("v3 contract properties (ADR-0022)", () => {
  it("round-trips descriptors with a stable hash", () => {
    fc.assert(
      fc.property(descriptorArb, (d) => {
        const bytes = encodeDescriptor(d);
        const decoded = parseDescriptor(String.fromCharCode(...bytes));
        expect(decoded).toEqual(d);
        expect(descriptorHash(decoded)).toBe(descriptorHash(d));
      }),
      FC_OPTS,
    );
  });

  it("validateDescriptor and parseDescriptor are total, including near-valid input", () => {
    fc.assert(
      fc.property(fc.anything(), jsonish, (value, text) => {
        total(() => validateDescriptor(value));
        total(() => parseDescriptor(text));
      }),
      FC_OPTS,
    );
    fc.assert(
      fc.property(
        descriptorArb,
        fc.constantFrom("v", "matchId", "versions", "seed", "mode", "map", "slots", "rules", "extra"),
        fc.anything(),
        (d, key, junk) => total(() => validateDescriptor({ ...d, [key]: junk })),
      ),
      FC_OPTS,
    );
  });

  it("parseControlMessage is total, including near-valid input", () => {
    const field = fc.oneof(u32, fc.integer(), fc.constant(null), fc.string({ maxLength: 16 }), fc.double());
    const nearly = fc
      .record(
        {
          type: fc.constantFrom("resumeState", "snapshotRejected", "caughtUp", "matchResult", "matchEnd"),
          tick: field,
          hash: field,
          data: fc.oneof(field, fc.base64String({ maxLength: 32 })),
          currentTurn: field,
          winnerTeam: field,
          reason: fc.oneof(field, fc.constantFrom(...MATCH_RESULT_REASONS, ...MATCH_END_REASONS)),
        },
        { requiredKeys: ["type"] },
      )
      .map((m) => JSON.stringify(m));
    fc.assert(
      fc.property(fc.oneof(jsonish, nearly), (text) => {
        total(() => {
          const msg = parseControlMessage(text);
          expect(parseControlMessage(JSON.stringify(msg))).toEqual(msg);
        });
      }),
      FC_OPTS,
    );
  });

  it("parseHandshake is total on welcome-shaped input", () => {
    const welcome = fc.record(
      {
        type: fc.constant("welcome"),
        playerId: u8,
        tickHz: u8,
        inputDelayTicks: u8,
        hashIntervalTicks: u8,
        startTick: u32,
        resumeToken: fc.oneof(fc.constant(""), fc.stringMatching(/^[0-9a-f]{32}$/), fc.anything()),
        descriptor: fc.oneof(descriptorArb, fc.anything()),
      },
      { requiredKeys: ["type"] },
    );
    fc.assert(
      fc.property(welcome, (m) => total(() => parseHandshake(JSON.stringify(m) ?? ""))),
      FC_OPTS,
    );
  });
});
