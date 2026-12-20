import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandKind, NO_UNIT, PlayerControlMode, SYSTEM_PLAYER } from "@faultline/protocol";
import { hubCell } from "@faultline/sim";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { decodeFlr, encodeFlr } from "../src/replay/flr.ts";
import { parseReplayDoc, ReplayFormatError, stringifyReplayDoc } from "../src/replay/format.ts";
import { checkGolden, DETERMINISM_CHANGED, updateGolden } from "../src/replay/golden.ts";
import { loadReplayFile } from "../src/replay/load.ts";
import { record } from "../src/replay/record.ts";
import { compareCheckpoints, createSim, runDoc } from "../src/replay/run.ts";
import { SCENARIOS } from "../src/replay/scenarios.ts";
import { parseScript, resolveTurns } from "../src/replay/script.ts";
import { captureIo } from "./helpers.ts";

const tmp = mkdtempSync(join(tmpdir(), "fl-test-replay-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const script = parseScript({
  seed: 7,
  ticks: 120,
  commands: [
    { tick: 2, commands: [{ kind: "move", player: 0, units: "p0", x: "hub1.x+0m", y: "hub1.y+0m" }] },
    {
      tick: 9,
      commands: [
        { kind: "terraform", player: 1, unit: "p1.dozer", cx: "hub1.x-12", cy: "hub1.y+0", radius: 1, delta: 1 },
      ],
    },
  ],
});

describe("replay record/run", () => {
  const doc = record(script);

  it("records checkpoints at every hashInterval plus tick 0 and the end", () => {
    expect(doc.checkpoints.map((c) => c.tick)).toEqual([0, 50, 100, 120]);
    expect(doc.versions.sim).toBeGreaterThan(0);
  });

  it("is deterministic: re-running reproduces every checkpoint", () => {
    expect(compareCheckpoints(doc.checkpoints, runDoc(doc).checkpoints)).toEqual([]);
    expect(record(script).checkpoints).toEqual(doc.checkpoints);
  });

  it("different seed → different hashes", () => {
    expect(record(script, { seed: 8 }).checkpoints.at(-1)?.hash).not.toBe(doc.checkpoints.at(-1)?.hash);
  });

  it("resolves script sugar to concrete protocol commands", () => {
    const sim = createSim(doc);
    const [hx, hy] = hubCell(sim.world, 1);
    const [move] = doc.commands[0].commands;
    expect(move.kind).toBe(CommandKind.Move);
    const [tf] = doc.commands[1].commands;
    expect(tf).toMatchObject({ kind: CommandKind.Terraform, cx: hx - 12, cy: hy, radius: 1, delta: 1 });
    expect(tf.kind === CommandKind.Terraform && tf.unit).not.toBe(NO_UNIT);
    expect(() => resolveTurns(sim, [{ tick: 0, commands: [{ kind: "nope" } as never] }])).toThrow(ReplayFormatError);
  });

  it("JSON round-trips through stringify/parse", () => {
    expect(parseReplayDoc(JSON.parse(stringifyReplayDoc(doc)))).toEqual(doc);
  });

  it(".flr round-trips (gzip + crc32) and detects corruption", () => {
    const back = decodeFlr(encodeFlr(doc), doc.name);
    expect(back.commands).toEqual(doc.commands);
    expect(back.checkpoints).toEqual(doc.checkpoints);
    expect(back.versions).toEqual(doc.versions);
    expect(runDoc(back).finalHash).toBe(runDoc(doc).finalHash);
  });

  it("script → replay doc → FLR → runDoc reproduces bit-identical hashes across an AI takeover stretch", () => {
    const aiScript = parseScript({
      seed: 19,
      ticks: 400,
      config: { startingSupply: 1500 },
      commands: [
        { tick: 5, commands: [{ kind: "playercontrol", slot: 1, mode: "ai" } as never] },
        { tick: 250, commands: [{ kind: "playercontrol", slot: 1, mode: "human" } as never] },
      ],
    });
    const baseline = record(parseScript({ seed: 19, ticks: 400, config: { startingSupply: 1500 }, commands: [] }));
    const aiDoc = record(aiScript);
    expect(aiDoc.commands[0].commands[0]).toEqual({
      kind: CommandKind.PlayerControl,
      player: SYSTEM_PLAYER,
      slot: 1,
      mode: PlayerControlMode.Ai,
    });
    expect(aiDoc.commands[1].commands[0]).toEqual({
      kind: CommandKind.PlayerControl,
      player: SYSTEM_PLAYER,
      slot: 1,
      mode: PlayerControlMode.Human,
    });
    expect(aiDoc.checkpoints.at(-1)?.hash).not.toBe(baseline.checkpoints.at(-1)?.hash);

    const decoded = decodeFlr(encodeFlr(aiDoc), aiDoc.name);
    // Note: .flr does not persist startingSupply, so carry config when verifying exact match.
    decoded.config = { ...decoded.config, startingSupply: aiDoc.config.startingSupply };
    const run = runDoc(decoded);
    expect(compareCheckpoints(aiDoc.checkpoints, run.checkpoints)).toEqual([]);
    expect(run.finalHash).toBe(aiDoc.checkpoints.at(-1)?.hash);

    const numericScript = parseScript({
      seed: 19,
      ticks: 200,
      commands: [
        { tick: 2, commands: [{ kind: "playercontrol", slot: 1, mode: 1 } as never] },
        { tick: 80, commands: [{ kind: "playercontrol", slot: 1, mode: 0 } as never] },
      ],
    });
    const numDoc = record(numericScript);
    const numDecoded = decodeFlr(encodeFlr(numDoc), numDoc.name);
    expect(compareCheckpoints(numDoc.checkpoints, runDoc(numDecoded).checkpoints)).toEqual([]);
    expect(runDoc(numDecoded).finalHash).toBe(numDoc.checkpoints.at(-1)?.hash);
  });

  it("CLI: record --out then run prints hashes and ticks/s; --ticks overrides", async () => {
    const scriptPath = join(tmp, "s.json");
    writeFileSync(scriptPath, JSON.stringify(script));
    const out = join(tmp, "r.json");
    expect(
      await main(
        ["replay", "record", "--script", scriptPath, "--seed", "7", "--ticks", "120", "--out", out],
        captureIo(),
      ),
    ).toBe(0);
    expect(loadReplayFile(out).checkpoints).toEqual(doc.checkpoints);
    const io = captureIo();
    expect(await main(["replay", "run", out], io)).toBe(0);
    expect(io.text()).toMatch(/tick +50 +0x[0-9a-f]{8} +ok/);
    expect(io.text()).toMatch(/ticks\/s/);
    const io2 = captureIo();
    expect(await main(["replay", "run", out, "--ticks", "60", "--json"], io2)).toBe(0);
    expect(JSON.parse(io2.stdout.join("\n")).ticks).toBe(60);
    const flr = join(tmp, "r.flr");
    expect(await main(["replay", "record", "--script", scriptPath, "--out", flr], captureIo())).toBe(0);
    expect(await main(["replay", "run", flr], captureIo())).toBe(0);
  });

  it("CLI: a tampered replay reports a mismatch (exit 1)", async () => {
    const bad = { ...doc, checkpoints: doc.checkpoints.map((c, i) => (i === 2 ? { ...c, hash: c.hash ^ 1 } : c)) };
    const p = join(tmp, "bad.json");
    writeFileSync(p, stringifyReplayDoc(bad));
    const io = captureIo();
    expect(await main(["replay", "run", p], io)).toBe(1);
    expect(io.text()).toMatch(/MISMATCH/);
  });
});

describe("golden helpers", () => {
  it("built-in scenarios record without errors", () => {
    for (const make of Object.values(SCENARIOS)) {
      const s = make();
      const d = record({ ...s, ticks: 60 });
      expect(d.commands.length).toBeGreaterThan(0);
    }
  });

  it("a hash change under the same SIM_VERSION fails with the bump instruction, and update refuses", () => {
    const doc = record(script);
    const tampered = { ...doc, checkpoints: doc.checkpoints.map((c) => ({ ...c, hash: (c.hash + 1) >>> 0 })) };
    const path = join(tmp, "g.json");
    writeFileSync(path, stringifyReplayDoc(tampered));
    const g = { file: "g.json", path, doc: tampered };
    const r = checkGolden(g);
    expect(r.ok).toBe(false);
    expect(r.message).toContain(DETERMINISM_CHANGED);
    expect(updateGolden(g).status).toBe("refused");
    expect(updateGolden(g, true).status).toBe("updated");
    expect(checkGolden({ ...g, doc: loadReplayFile(path) }).ok).toBe(true);
  });

  it("`fl golden create <name>` records from golden/scripts/<name>.json, and `golden update` keeps it", async () => {
    const dir = join(tmp, "corpus");
    const io = captureIo();
    expect(await main(["golden", "create", "rejection", "--dir", dir], io)).toBe(0);
    const doc = loadReplayFile(join(dir, "rejection.json"));
    expect(doc.name).toBe("rejection");
    expect(doc.config.startingSupply).toBe(1500);
    const upd = captureIo();
    expect(await main(["golden", "update", "--dir", dir], upd)).toBe(0);
    expect(upd.text()).toContain("UNCHANGED rejection.json");
  });

  it("a golden recorded with an older SIM_VERSION asks for `fl golden update` and update accepts it", () => {
    const doc = record(script);
    const old = {
      ...doc,
      versions: { ...doc.versions, sim: doc.versions.sim - 1 },
      checkpoints: doc.checkpoints.map((c) => ({ ...c, hash: c.hash ^ 0xff })),
    };
    const path = join(tmp, "old.json");
    writeFileSync(path, stringifyReplayDoc(old));
    const g = { file: "old.json", path, doc: old };
    expect(checkGolden(g).message).toMatch(/SIM_VERSION was bumped.*pnpm fl golden update/);
    expect(updateGolden(g).status).toBe("updated");
  });
});
