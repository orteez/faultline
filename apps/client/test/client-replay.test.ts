import { CommandKind, NO_UNIT } from "@faultline/protocol";
import type { ReplayDataPayload } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import {
  parseClientReplay,
  REPLAY_FORMAT,
  REPLAY_STORAGE_KEY,
  serializeClientReplay,
} from "../src/replay/client-replay.ts";

function makePayload(overrides: Partial<ReplayDataPayload> = {}): ReplayDataPayload {
  return {
    seed: 5005,
    ticks: 120,
    simVersion: 4,
    protocolVersion: 1,
    contentVersion: 2229505867,
    config: {
      width: 128,
      height: 128,
      players: 2,
      startingSupply: 1500,
      chargeTerraform: true,
    },
    commands: [
      {
        tick: 4,
        commands: [
          {
            kind: CommandKind.Terraform,
            player: 0,
            unit: NO_UNIT,
            cx: 40,
            cy: 56,
            radius: 1,
            delta: 1,
          },
        ],
      },
      {
        tick: 12,
        commands: [{ kind: CommandKind.Stop, player: 1, units: [8, 9] }],
      },
    ],
    checkpoints: [
      { tick: 0, hash: 2022929755 },
      { tick: 50, hash: 2607637190 },
      { tick: 100, hash: 4035642766 },
      { tick: 120, hash: 1863708438 },
    ],
    ...overrides,
  };
}

describe("client-replay serialization", () => {
  it("exports the expected pending replay storage key", () => {
    expect(REPLAY_STORAGE_KEY).toBe("faultline.replay.pending.v1");
  });

  it("round-trips a ReplayDataPayload through faultline-golden@1 JSON", () => {
    const payload = makePayload();
    const json = serializeClientReplay(payload, "skirmish-test");
    const doc = parseClientReplay(json);

    expect(doc.format).toBe(REPLAY_FORMAT);
    expect(doc.name).toBe("skirmish-test");
    expect(doc.mode).toBe("1v1");
    expect(doc.seed).toBe(5005);
    expect(doc.ticks).toBe(120);
    expect(doc.hashInterval).toBe(50);
    expect(doc.versions).toEqual({
      sim: 4,
      protocol: 1,
      content: 2229505867,
    });
    expect(doc.config).toEqual(payload.config);
    expect(doc.commands).toEqual(payload.commands);
    expect(doc.checkpoints).toEqual(payload.checkpoints);
  });

  it("derives default name and mode for larger player counts", () => {
    const json = serializeClientReplay(
      makePayload({
        seed: 42,
        config: { width: 128, height: 128, players: 4, startingSupply: 1000, chargeTerraform: false },
      }),
    );
    const doc = parseClientReplay(json);
    expect(doc.name).toBe("match-42");
    expect(doc.mode).toBe("2v2");
  });

  it("rejects malformed JSON and invalid replay shapes", () => {
    const valid = JSON.parse(serializeClientReplay(makePayload())) as Record<string, unknown>;

    expect(() => parseClientReplay("{not json")).toThrow(/Invalid replay JSON/);
    expect(() => parseClientReplay("null")).toThrow(/JSON object/);
    expect(() => parseClientReplay("[]")).toThrow(/JSON object/);
    expect(() => parseClientReplay(JSON.stringify({ ...valid, format: "other@2" }))).toThrow(/unsupported format/);
    expect(() => parseClientReplay(JSON.stringify({ ...valid, seed: 12.5 }))).toThrow(/seed/);
    expect(() => parseClientReplay(JSON.stringify({ ...valid, seed: "42" }))).toThrow(/seed/);
    expect(() => parseClientReplay(JSON.stringify({ ...valid, config: null }))).toThrow(/config/);
    expect(() =>
      parseClientReplay(JSON.stringify({ ...valid, config: { width: 0, height: 128, players: 2 } })),
    ).toThrow(/width/);
    expect(() =>
      parseClientReplay(JSON.stringify({ ...valid, config: { width: 128, height: 128, players: 0 } })),
    ).toThrow(/players/);
    expect(() =>
      parseClientReplay(
        JSON.stringify({ ...valid, config: { width: 128, height: 128, players: 2, startingSupply: -1 } }),
      ),
    ).toThrow(/startingSupply/);
    expect(() =>
      parseClientReplay(
        JSON.stringify({ ...valid, config: { width: 128, height: 128, players: 2, chargeTerraform: "yes" } }),
      ),
    ).toThrow(/chargeTerraform/);
    expect(() => parseClientReplay(JSON.stringify({ ...valid, commands: "bad" }))).toThrow(/commands/);
    expect(() =>
      parseClientReplay(
        JSON.stringify({
          ...valid,
          commands: [
            { tick: 10, commands: [] },
            { tick: 5, commands: [] },
          ],
        }),
      ),
    ).toThrow(/sorted/);
    expect(() => parseClientReplay(JSON.stringify({ ...valid, commands: [{ tick: -1, commands: [] }] }))).toThrow(
      /non-negative integer/,
    );
    expect(() => parseClientReplay(JSON.stringify({ ...valid, commands: [{ tick: 1, commands: "nope" }] }))).toThrow(
      /commands array/,
    );
    expect(() => parseClientReplay(JSON.stringify({ ...valid, checkpoints: [{ tick: 0, hash: "abc" }] }))).toThrow(
      /checkpoint/,
    );
    expect(() => parseClientReplay(JSON.stringify({ ...valid, versions: { sim: 4 } }))).toThrow(/versions/);
    expect(() => parseClientReplay(JSON.stringify({ ...valid, ticks: -5 }))).toThrow(/ticks/);
  });
});
