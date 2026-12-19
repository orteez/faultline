import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandKind, NO_UNIT } from "@faultline/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { diffReplays } from "../src/replay/diff.ts";
import { type ReplayDoc, stringifyReplayDoc } from "../src/replay/format.ts";
import { record } from "../src/replay/record.ts";
import { captureIo } from "./helpers.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fl-diff-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function baseReplay(): ReplayDoc {
  return record(
    {
      name: "diff-sample",
      description: "synthetic replay for diff tests",
      seed: 1234,
      ticks: 120,
      mode: "1v1",
      config: { width: 128, height: 128, players: 2, chargeTerraform: true },
      commands: [
        {
          tick: 20,
          commands: [{ kind: CommandKind.Terraform, player: 0, unit: NO_UNIT, cx: 20, cy: 20, radius: 1, delta: 1 }],
        },
        {
          tick: 75,
          commands: [{ kind: CommandKind.Terraform, player: 0, unit: NO_UNIT, cx: 22, cy: 22, radius: 1, delta: 1 }],
        },
      ],
    },
    { hashInterval: 50 },
  );
}

describe("diffReplays & fl replay diff", () => {
  it("exits 0 with no divergence for identical replays", async () => {
    const dir = makeTempDir();
    const doc = baseReplay();
    const pathA = join(dir, "a.json");
    const pathB = join(dir, "b.json");
    writeFileSync(pathA, stringifyReplayDoc(doc));
    writeFileSync(pathB, stringifyReplayDoc(doc));

    const io = captureIo();
    const code = await main(["replay", "diff", pathA, pathB, "--json"], io);
    expect(code).toBe(0);
    const parsed = JSON.parse(io.stdout.join("\n"));
    expect(parsed.mode).toBe("replays");
    expect(parsed.identical).toBe(true);
    expect(parsed.firstDivergentTick).toBeNull();
    expect(parsed.dumpDiff).toBeNull();
  });

  it("locates the exact first divergent tick and differing sections for a modified replay", async () => {
    const dir = makeTempDir();
    const docA = baseReplay();
    const docB = record(
      {
        name: "diff-sample",
        description: "synthetic replay with modified command at tick 75",
        seed: 1234,
        ticks: 120,
        mode: "1v1",
        config: { width: 128, height: 128, players: 2, chargeTerraform: true },
        commands: [
          {
            tick: 20,
            commands: [{ kind: CommandKind.Terraform, player: 0, unit: NO_UNIT, cx: 20, cy: 20, radius: 1, delta: 1 }],
          },
          {
            tick: 75,
            commands: [{ kind: CommandKind.Terraform, player: 0, unit: NO_UNIT, cx: 22, cy: 22, radius: 1, delta: -1 }],
          },
        ],
      },
      { hashInterval: 50 },
    );

    const pathA = join(dir, "a.json");
    const pathB = join(dir, "b.json");
    writeFileSync(pathA, stringifyReplayDoc(docA));
    writeFileSync(pathB, stringifyReplayDoc(docB));

    const io = captureIo();
    const code = await main(["replay", "diff", pathA, pathB, "--json"], io);
    expect(code).toBe(1);
    const parsed = JSON.parse(io.stdout.join("\n"));
    expect(parsed.mode).toBe("replays");
    expect(parsed.identical).toBe(false);
    expect(parsed.lastMatchingCheckpoint).toBe(50);
    expect(parsed.firstDivergentTick).toBe(76);
    expect(parsed.hashA).not.toBe(parsed.hashB);
    expect(parsed.commands.tick).toBe(75);
    expect(parsed.commands.a[0].delta).toBe(1);
    expect(parsed.commands.b[0].delta).toBe(-1);
    const sectionNames = parsed.dumpDiff.sections.map((s: { name: string }) => s.name);
    expect(sectionNames).toContain("world.heights");
    const heightsDiff = parsed.dumpDiff.sections.find((s: { name: string }) => s.name === "world.heights");
    expect(heightsDiff.totalDiffs).toBeGreaterThan(0);
    expect(heightsDiff.diffs.length).toBeGreaterThan(0);
  });

  it("does not trust stale checkpoints when commands differ before the checkpoint", () => {
    const dir = makeTempDir();
    const docA = baseReplay();
    const docB = JSON.parse(readFileSync(join(dir, writeCopy(dir, "src.json", docA)), "utf8")) as ReplayDoc;
    // Mutate command at tick 20 while keeping docA's matching checkpoint at tick 50.
    docB.commands[0].commands[0] = {
      kind: CommandKind.Terraform,
      player: 0,
      unit: NO_UNIT,
      cx: 20,
      cy: 20,
      radius: 1,
      delta: -1,
    };
    const pathA = join(dir, "a.json");
    const pathB = join(dir, "b.json");
    writeFileSync(pathA, stringifyReplayDoc(docA));
    writeFileSync(pathB, stringifyReplayDoc(docB));

    const res = diffReplays(pathA, pathB);
    expect(res.mode).toBe("replays");
    if (res.mode !== "replays") throw new Error("expected replays mode");
    expect(res.identical).toBe(false);
    expect(res.firstDivergentTick).toBe(21);
    expect(res.commands?.tick).toBe(20);
  });

  it("diffs a replay against an ADR-0020 engine hash artifact", async () => {
    const dir = makeTempDir();
    const doc = baseReplay();
    const replayPath = join(dir, "diff-sample.json");
    const artifactPath = join(dir, "firefox.json");
    writeFileSync(replayPath, stringifyReplayDoc(doc));

    const badCheckpoints = doc.checkpoints.map((c) => (c.tick === 100 ? { ...c, hash: (c.hash ^ 1) >>> 0 } : c));
    writeFileSync(
      artifactPath,
      JSON.stringify({
        engine: "firefox",
        replays: {
          "diff-sample.json": { checkpoints: badCheckpoints, elapsedMs: 12.3 },
        },
      }),
    );

    const io = captureIo();
    const code = await main(["replay", "diff", replayPath, artifactPath, "--json"], io);
    expect(code).toBe(1);
    const parsed = JSON.parse(io.stdout.join("\n"));
    expect(parsed.mode).toBe("engine");
    expect(parsed.identical).toBe(false);
    expect(parsed.replay).toBe("diff-sample.json");
    expect(parsed.engine).toBe("firefox");
    expect(parsed.lastMatchingTick).toBe(50);
    expect(parsed.firstDivergentTick).toBe(100);
    expect(parsed.expectedHash).toBe(doc.checkpoints.find((c) => c.tick === 100)?.hash);
    expect(parsed.actualHash).toBe(badCheckpoints.find((c) => c.tick === 100)?.hash);
    expect(parsed.window).toEqual({ fromTick: 50, toTick: 100 });
  });

  it("returns exit code 1 when a file is missing", async () => {
    const dir = makeTempDir();
    const io = captureIo();
    const code = await main(["replay", "diff", join(dir, "missing-a.json"), join(dir, "missing-b.json")], io);
    expect(code).toBe(1);
    expect(io.stderr.join("\n")).toContain("file not found");
  });
});

function writeCopy(dir: string, name: string, doc: ReplayDoc): string {
  writeFileSync(join(dir, name), stringifyReplayDoc(doc));
  return name;
}
