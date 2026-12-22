import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import type { ReplayDocInput, ReplayRunOutput } from "../src/replay.worker.ts";

interface GoldenJson extends ReplayDocInput {
  versions: { sim: number; protocol: number; content: number };
  checkpoints: { tick: number; hash: number }[];
}

const repoRoot = resolve(import.meta.dirname, "../../..");
// The nightly run points this at a corpus of goldens plus long recorded replays (ADR-0020).
const goldenDir = resolve(repoRoot, process.env.FAULTLINE_CORPUS_DIR || "packages/devkit/golden");
const outDir = join(repoRoot, "artifacts/replay-hashes");

function loadGoldens(): { file: string; doc: GoldenJson }[] {
  return readdirSync(goldenDir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((file) => ({
      file,
      doc: JSON.parse(readFileSync(join(goldenDir, file), "utf8")) as GoldenJson,
    }));
}

test("golden replays match inside dedicated Web Worker (ADR-0020)", async ({ page }, testInfo) => {
  if (process.env.FAULTLINE_CORPUS_DIR) test.setTimeout(20 * 60_000);
  const engine = testInfo.project.name;
  const goldens = loadGoldens();
  expect(goldens.length).toBeGreaterThanOrEqual(5);

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto("http://127.0.0.1:4173/");
  await page.waitForFunction(() => typeof (window as { __runReplay?: unknown }).__runReplay === "function");

  const userAgent = await page.evaluate(() => navigator.userAgent);
  const replays: Record<string, ReplayRunOutput> = {};
  let simVersion = 0;
  let protocolVersion = 0;
  let contentVersion = 0;

  for (const { file, doc } of goldens) {
    const result = await page.evaluate(
      (input) =>
        (window as unknown as { __runReplay: (d: ReplayDocInput) => Promise<ReplayRunOutput> }).__runReplay(input),
      doc,
    );
    expect(result.checkpoints, `${engine} checkpoint count mismatch on ${file}`).toHaveLength(doc.checkpoints.length);
    for (let i = 0; i < doc.checkpoints.length; i++) {
      const exp = doc.checkpoints[i];
      const got = result.checkpoints[i];
      expect(got?.tick, `${engine} tick mismatch on ${file}`).toBe(exp?.tick);
      expect(got?.hash, `${engine} hash mismatch on ${file} tick ${exp?.tick}`).toBe(exp?.hash);
    }
    simVersion = result.simVersion;
    protocolVersion = result.protocolVersion;
    contentVersion = result.contentVersion;
    replays[file] = result;
  }

  expect(pageErrors).toEqual([]);

  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, `${engine}.json`),
    `${JSON.stringify({ engine, userAgent, simVersion, protocolVersion, contentVersion, replays }, null, 2)}\n`,
  );
});
