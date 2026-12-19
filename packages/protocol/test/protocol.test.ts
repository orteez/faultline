import { describe, expect, it } from "vitest";
import {
  type BinaryMessage,
  type Command,
  CommandKind,
  checkHello,
  commandSize,
  decodeCommand,
  decodeMessage,
  encodeCommand,
  encodeMessage,
  MsgType,
  makeHello,
  NO_UNIT,
  PlayerControlMode,
  PROTOCOL_VERSION,
  ProtocolError,
  parseHandshake,
  SYSTEM_PLAYER,
} from "../src/index.ts";

const samples: Command[] = [
  { kind: CommandKind.Move, player: 1, flags: 1, units: [1, 2, 3, 4], x: 123 * 65536, y: -5 * 65536 },
  { kind: CommandKind.Attack, player: 0, flags: 0, units: [7, 65535], target: 42 },
  { kind: CommandKind.Build, player: 2, hub: 10, socket: 4, buildingType: 3 },
  { kind: CommandKind.Train, player: 3, building: 11, unitType: 2, count: 5 },
  { kind: CommandKind.Terraform, player: 1, unit: NO_UNIT, cx: 10, cy: 20, radius: 1, delta: -1 },
  { kind: CommandKind.CastPower, player: 5, slot: 3, cx: 1, cy: 2, cx2: 300, cy2: 400 },
  { kind: CommandKind.Stop, player: 0, units: [9, 8] },
  { kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Ai },
];

describe("command encoding", () => {
  it("round-trips every command kind", () => {
    for (const c of samples) {
      const bytes = encodeCommand(c);
      expect(bytes.byteLength).toBe(commandSize(c));
      expect(decodeCommand(bytes)).toEqual(c);
    }
  });

  it("typical commands are ≤ 22 bytes", () => {
    const sizes = Object.fromEntries(samples.map((c) => [c.kind, encodeCommand(c).byteLength]));
    expect(sizes[CommandKind.Terraform]).toBe(12);
    expect(sizes[CommandKind.Move]).toBe(22); // 4 units
    expect(sizes[CommandKind.Build]).toBe(8);
    expect(sizes[CommandKind.Train]).toBe(8);
    expect(sizes[CommandKind.CastPower]).toBe(14);
    expect(sizes[CommandKind.Stop]).toBe(9);
    expect(sizes[CommandKind.PlayerControl]).toBe(6);
    for (const s of Object.values(sizes)) expect(s).toBeLessThanOrEqual(22);
  });

  it("rejects malformed input", () => {
    const good = encodeCommand(samples[4]);
    expect(() => decodeCommand(good.subarray(0, 6))).toThrow(ProtocolError);
    const badKind = good.slice();
    badKind[0] = 99;
    expect(() => decodeCommand(badKind)).toThrow(ProtocolError);
    const badLen = good.slice();
    badLen[2] = 7; // bodyLen mismatch with layout
    expect(() => decodeCommand(badLen.subarray(0, 11))).toThrow(ProtocolError);
    expect(() => encodeCommand({ kind: CommandKind.Stop, player: 0, units: [] })).toThrow(ProtocolError);
    expect(() =>
      encodeCommand({ kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 0, mode: 2 as 0 }),
    ).toThrow(ProtocolError);
    const badMode = encodeCommand(samples[7]).slice();
    badMode[5] = 2;
    expect(() => decodeCommand(badMode)).toThrow(ProtocolError);
  });
});

describe("framing", () => {
  it("matches the worked example in WIRE.md byte-for-byte", () => {
    const bytes = encodeMessage({
      type: MsgType.Turn,
      tick: 300,
      commands: [{ kind: CommandKind.Terraform, player: 1, unit: NO_UNIT, cx: 10, cy: 20, radius: 1, delta: 1 }],
    });
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(" ");
    expect(hex).toBe("01 2c 01 00 00 01 00 05 01 08 00 ff ff 0a 00 14 00 01 01");
  });

  it("round-trips turn / submit / hash / ping", () => {
    const msgs: BinaryMessage[] = [
      { type: MsgType.Turn, tick: 123456, commands: samples },
      { type: MsgType.Turn, tick: 0, commands: [] },
      { type: MsgType.Submit, targetTick: 99, commands: samples.slice(0, 2) },
      { type: MsgType.Hash, tick: 50, hash: 0xdeadbeef },
      { type: MsgType.Ping, nonce: 7 },
      { type: MsgType.Pong, nonce: 0xffffffff },
    ];
    for (const m of msgs) expect(decodeMessage(encodeMessage(m))).toEqual(m);
  });

  it("empty turn is 7 bytes; hash is 9 bytes", () => {
    expect(encodeMessage({ type: MsgType.Turn, tick: 1, commands: [] }).byteLength).toBe(7);
    expect(encodeMessage({ type: MsgType.Hash, tick: 1, hash: 1 }).byteLength).toBe(9);
  });

  it("rejects trailing bytes and unknown types", () => {
    const b = encodeMessage({ type: MsgType.Hash, tick: 1, hash: 1 });
    const t = encodeMessage({ type: MsgType.Turn, tick: 1, commands: [] });
    const extra = new Uint8Array(t.byteLength + 1);
    extra.set(t);
    expect(() => decodeMessage(extra)).toThrow(ProtocolError);
    const bad = b.slice();
    bad[0] = 200;
    expect(() => decodeMessage(bad)).toThrow(ProtocolError);
  });
});

describe("handshake", () => {
  it("hello round-trips through JSON and passes version checks", () => {
    const hello = makeHello({ simVersion: 1, contentVersion: 0x12345678, matchId: "m1", clientBuild: "0.1.0" });
    expect(hello.protocolVersion).toBe(PROTOCOL_VERSION);
    const parsed = parseHandshake(JSON.stringify(hello));
    expect(parsed).toEqual(hello);
    expect(checkHello(hello, { simVersion: 1, contentVersion: 0x12345678 })).toBeNull();
    expect(checkHello(hello, { simVersion: 2 })).toBe("sim_mismatch");
    expect(checkHello(hello, { contentVersion: 1 })).toBe("content_mismatch");
    expect(checkHello({ ...hello, protocolVersion: 999 }, {})).toBe("protocol_mismatch");
  });
  it("rejects malformed handshakes", () => {
    expect(() => parseHandshake("not json")).toThrow(ProtocolError);
    expect(() => parseHandshake('{"type":"hello","protocolVersion":"1"}')).toThrow(ProtocolError);
    expect(() => parseHandshake('{"type":"reject","reason":"nope"}')).toThrow(ProtocolError);
    expect(parseHandshake('{"type":"reject","reason":"match_full"}')).toEqual({ type: "reject", reason: "match_full" });
  });
});
