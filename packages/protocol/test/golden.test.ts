/**
 * Cross-language contract: the Go relay (server/internal/protocol) generates golden byte vectors;
 * the TS codec must decode each one to the same value and re-encode it to identical bytes.
 * If this fails, TS and Go disagree on the wire format: fix the code, never the fixture,
 * unless PROTOCOL_VERSION is being bumped deliberately.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type BinaryMessage,
  type Command,
  CommandKind,
  decodeMessage,
  encodeMessage,
  MsgType,
  PROTOCOL_VERSION,
} from "../src/index.ts";

interface GoldenVector {
  name: string;
  hex: string;
  value: { msg: string; [k: string]: unknown };
}
interface Golden {
  protocolVersion: number;
  vectors: GoldenVector[];
}

const goldenPath = fileURLToPath(new URL("../../../server/internal/protocol/testdata/golden.json", import.meta.url));
const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as Golden;

const KIND_BY_NAME: Record<string, number> = {
  move: CommandKind.Move,
  attack: CommandKind.Attack,
  build: CommandKind.Build,
  train: CommandKind.Train,
  terraform: CommandKind.Terraform,
  castPower: CommandKind.CastPower,
  stop: CommandKind.Stop,
  playerControl: CommandKind.PlayerControl,
};

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function fromHex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Convert the Go JSON shape ({kind, player, body:{...}}) to the TS Command shape (flat). */
function toCommand(c: { kind: string; player: number; body: Record<string, unknown> }): Command {
  const kind = KIND_BY_NAME[c.kind];
  if (kind === undefined) throw new Error(`unknown kind ${c.kind}`);
  return { kind, player: c.player, ...c.body } as unknown as Command;
}

function toMessage(v: GoldenVector["value"]): BinaryMessage {
  const cmds = (v.commands as Parameters<typeof toCommand>[0][] | undefined)?.map(toCommand) ?? [];
  switch (v.msg) {
    case "turn":
      return { type: MsgType.Turn, tick: v.tick as number, commands: cmds };
    case "submit":
      return { type: MsgType.Submit, targetTick: v.targetTick as number, commands: cmds };
    case "hash":
      return { type: MsgType.Hash, tick: v.tick as number, hash: v.stateHash as number };
    case "ping":
      return { type: MsgType.Ping, nonce: v.nonce as number };
    case "pong":
      return { type: MsgType.Pong, nonce: v.nonce as number };
    default:
      throw new Error(`unknown msg ${v.msg}`);
  }
}

describe("Go golden vectors", () => {
  it("share our PROTOCOL_VERSION", () => {
    expect(golden.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  for (const vec of golden.vectors) {
    it(`${vec.name}: decode matches and re-encode is byte-identical`, () => {
      const expected = toMessage(vec.value);
      expect(decodeMessage(fromHex(vec.hex))).toEqual(expected);
      expect(hex(encodeMessage(expected))).toBe(vec.hex);
    });
  }
});
