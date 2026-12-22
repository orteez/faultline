import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MatchDescriptor, Replay } from "@faultline/protocol";
import { CommandKind, PlayerControlMode, SYSTEM_PLAYER } from "@faultline/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { paths } from "../src/paths.ts";
import { readFlr, recordReplay, verifyReplay, writeFlr } from "../src/replay/flr.ts";
import { loadReplayFile } from "../src/replay/load.ts";
import { currentVersions } from "../src/replay/record.ts";
import { runDoc } from "../src/replay/run.ts";
import { captureIo } from "./helpers.ts";

const tmp = mkdtempSync(join(tmpdir(), "fl-test-flr2-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const index = JSON.parse(readFileSync(join(paths.root, "maps/index.json"), "utf8")) as {
  maps: { id: string; hash: string }[];
};

/** A starter map with non-default leaders, disasters on and the takeover AI playing both sides. */
function record(id: string, hash: number, ticks = 400, embed?: Uint8Array): Replay {
  const descriptor: MatchDescriptor = {
    v: 1,
    matchId: "test",
    versions: currentVersions(),
    seed: 41,
    mode: "1v1",
    map: { id, hash },
    slots: [
      { slot: 0, team: 0, leader: "mara", controller: "human" },
      { slot: 1, team: 1, leader: "terra", controller: "human" },
    ],
    rules: { disasters: "chaos", startingSupply: 900, allowUnitlessTerraform: false, fog: true },
  };
  const takeover = [0, 1].map((slot) => ({
    kind: CommandKind.PlayerControl,
    player: SYSTEM_PLAYER,
    slot,
    mode: PlayerControlMode.Ai,
  }));
  return recordReplay(descriptor, {
    ticks,
    turns: [{ tick: 0, commands: takeover }],
    names: [{ slot: 0, name: "Ada" }],
    map: embed,
    embedMap: embed !== undefined,
  });
}

const canyon = index.maps[0];
const canyonHash = Number.parseInt(canyon.hash, 16);

describe("FLR2 playback", () => {
  it.each(index.maps)("records and verifies $id", ({ id, hash }) => {
    const replay = readFlr(writeFlr(record(id, Number.parseInt(hash, 16))));
    expect(verifyReplay(replay)).toMatchObject({ ok: true, ticks: 400, checkpoints: 9 });
  });

  const replay = record(canyon.id, canyonHash);

  it("plays an embedded map that does not ship with the game", () => {
    const bytes = new Uint8Array(readFileSync(join(paths.root, `maps/${canyon.id}.fmap`)));
    const custom = record("not-shipped", canyonHash, 100, bytes);
    expect(verifyReplay(readFlr(writeFlr(custom)))).toMatchObject({ ok: true });
  });

  it("refuses another version, naming the one needed", () => {
    const d = replay.descriptor;
    const old = { ...replay, descriptor: { ...d, versions: { ...d.versions, sim: 999 } } };
    const verdict = verifyReplay(old);
    expect(verdict).toMatchObject({ ok: false, problem: "versions" });
    expect(!verdict.ok && verdict.message).toContain("sim 999");
  });

  it("refuses a missing or altered map", () => {
    const d = replay.descriptor;
    for (const map of [
      { id: canyon.id, hash: canyonHash ^ 1 },
      { id: "nowhere", hash: canyonHash },
    ]) {
      expect(verifyReplay({ ...replay, descriptor: { ...d, map } })).toMatchObject({ ok: false, problem: "map" });
    }
  });

  it("stops at tick 0, at a bad checkpoint and at a bad final hash", () => {
    const d = replay.descriptor;
    const seeded = { ...replay, descriptor: { ...d, seed: d.seed + 1 } };
    expect(verifyReplay(seeded)).toMatchObject({ ok: false, problem: "tick0", tick: 0 });
    const flipped = replay.checkpoints.map((c) => (c.tick === 150 ? { ...c, hash: (c.hash ^ 1) >>> 0 } : c));
    expect(verifyReplay({ ...replay, checkpoints: flipped })).toMatchObject({
      ok: false,
      problem: "checkpoint",
      tick: 150,
    });
    const short = { ...replay, checkpoints: replay.checkpoints.slice(0, -1) };
    expect(verifyReplay({ ...short, finalHash: (replay.finalHash ^ 1) >>> 0 })).toMatchObject({
      ok: false,
      problem: "finalHash",
      tick: 400,
    });
    expect(verifyReplay({ ...short, finalHash: 0 })).toMatchObject({ ok: true });
  });

  it("CLI: verify, dump --json, run and diff", async () => {
    const file = join(tmp, "m.flr");
    writeFileSync(file, writeFlr(replay));
    expect(await main(["replay", "verify", file], captureIo())).toBe(0);
    const dump = captureIo();
    expect(await main(["replay", "dump", file, "--json"], dump)).toBe(0);
    const parsed = JSON.parse(dump.stdout.join("\n"));
    expect(parsed.descriptor.slots[0].leader).toBe("mara");
    expect(parsed.turns[0].commands).toHaveLength(2);
    expect(await main(["replay", "dump", file], captureIo())).toBe(0);
    expect(await main(["replay", "run", file], captureIo())).toBe(0);
    expect(runDoc(loadReplayFile(file)).finalHash).toBe(replay.finalHash);
    expect(await main(["replay", "diff", file, file], captureIo())).toBe(0);

    const bad = join(tmp, "bad.flr");
    writeFileSync(bad, Buffer.from("FLR1 is gone"));
    const io = captureIo();
    expect(await main(["replay", "verify", bad], io)).toBe(1);
    expect(io.text()).toMatch(/not an FLR2 file/);
  });
});
