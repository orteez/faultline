import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";

interface PerfSummary {
  samples: number;
  fpsP50: number;
  frameP50Ms: number;
  frameP95Ms: number;
  simTickP95Ms: number;
  drawCalls: number;
  unitDrawCalls: number;
  entities: number;
  [key: string]: unknown;
}

interface PerfHook {
  summary: () => PerfSummary;
  exportReport: () => PerfSummary & { schemaVersion: number; simVersion: number; exportedAt: string };
}

interface ClientHook {
  perf?: PerfHook;
}

const repoRoot = resolve(import.meta.dirname, "../../..");
const outDir = join(repoRoot, "artifacts/render-bench");

test("render perf benchmark units300 (ADR-0024)", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "Render bench runs on Chromium");

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.goto("http://127.0.0.1:4174/?webgl&perf&e2e&bench=units300&seed=20261216");
  await page.waitForFunction(
    () => {
      const perf = (window as unknown as { __faultline?: ClientHook }).__faultline?.perf;
      if (!perf) return false;
      const s = perf.summary();
      return s.entities >= 250 && s.samples >= 60;
    },
    undefined,
    { timeout: 45_000 },
  );

  const report = await page.evaluate(() => {
    const fl = (window as unknown as { __faultline: { perf: PerfHook } }).__faultline;
    return fl.perf.exportReport();
  });

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${testInfo.project.name}.json`), `${JSON.stringify(report, null, 2)}\n`);

  console.info(
    `[render-bench:${testInfo.project.name}] fpsP50=${report.fpsP50} frameP50Ms=${report.frameP50Ms} frameP95Ms=${report.frameP95Ms} simTickP95Ms=${report.simTickP95Ms} drawCalls=${report.drawCalls} unitDrawCalls=${report.unitDrawCalls} entities=${report.entities}`,
  );

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(report.entities).toBeGreaterThanOrEqual(250);
  expect(report.unitDrawCalls).toBeLessThanOrEqual(16);
  expect(report.simTickP95Ms).toBeLessThan(8);
});
